//! Linux 与旧版 Tauri 单实例插件共用同一 D-Bus 接口，升级过程中也能互相唤起。

use std::time::Duration;
use tauri::{Manager, Resource, plugin::TauriPlugin};
use zbus::{Connection, connection::Builder};

struct Instance {
    callback: Box<dyn Fn(Vec<String>, String) + Send + Sync>,
}

#[zbus::interface(name = "org.SingleInstance.DBus", spawn = false)]
impl Instance {
    fn execute_callback(&self, argv: Vec<String>, cwd: String) {
        (self.callback)(argv, cwd);
    }
}

// Tauri 退出时清空资源表，关闭连接并释放总线名。
struct InstanceLock {
    _connection: Connection,
}

impl Resource for InstanceLock {}

enum Startup {
    Primary(Connection),
    Forwarded,
    Standalone,
}

async fn claim_or_forward(
    identifier: &str,
    instance: Instance,
    args: Vec<String>,
    cwd: String,
) -> zbus::Result<Startup> {
    let name = format!("{identifier}.SingleInstance");
    let path = format!("/{}", name.replace('.', "/").replace('-', "_"));
    let session = || Builder::session().method_timeout(Duration::from_secs(5));
    let primary = session()
        .name(name.as_str())
        .allow_name_replacements(false)
        .replace_existing_names(false)
        .serve_at(path.as_str(), instance)
        .build()
        .await;
    match primary {
        Ok(connection) => Ok(Startup::Primary(connection)),
        Err(zbus::Error::NameTaken) => {
            // 只有主实例确认接收后，调用方才可以成功退出。
            session()
                .build()
                .await?
                .call_method(
                    Some(name.as_str()),
                    path.as_str(),
                    Some("org.SingleInstance.DBus"),
                    "ExecuteCallback",
                    &(args, cwd),
                )
                .await?;
            Ok(Startup::Forwarded)
        }
        Err(error) => {
            // 无桌面会话总线时仍允许使用本地播放器。
            log::warn!("单实例服务不可用，继续启动: {error}");
            Ok(Startup::Standalone)
        }
    }
}

pub fn init(
    callback: impl Fn(&tauri::AppHandle, Vec<String>, String) + Send + Sync + 'static,
) -> TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::<tauri::Wry>::new("single-instance")
        .setup(move |app, _| {
            let handle = app.clone();
            let instance = Instance {
                callback: Box::new(move |args, cwd| callback(&handle, args, cwd)),
            };
            let args = std::env::args_os().map(|s| s.to_string_lossy().into_owned()).collect();
            let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
            match tauri::async_runtime::block_on(claim_or_forward(
                &app.config().identifier,
                instance,
                args,
                cwd,
            ))? {
                Startup::Primary(connection) => {
                    app.resources_table().add(InstanceLock { _connection: connection });
                }
                Startup::Forwarded => {
                    app.cleanup_before_exit();
                    std::process::exit(0);
                }
                Startup::Standalone => {}
            }
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires an isolated dbus-run-session"]
    async fn forwards_arguments_to_the_running_desktop_and_releases_name() {
        let id = format!("org.example.QuietMusicTest.p{}", std::process::id());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let primary = Instance {
            callback: Box::new(move |args, cwd| tx.send((args, cwd)).unwrap()),
        };
        let secondary = || Instance { callback: Box::new(|_, _| panic!("unexpected primary")) };
        let Startup::Primary(connection) = claim_or_forward(&id, primary, vec![], String::new())
            .await.unwrap() else { panic!("D-Bus name was not acquired"); };

        let args = vec!["quietmusic".into(), "--play".into(), "专辑 A/01.opus".into()];
        let cwd = "/home/example/Music".to_string();
        let result = claim_or_forward(&id, secondary(), args.clone(), cwd.clone()).await.unwrap();
        assert!(matches!(result, Startup::Forwarded));
        assert_eq!(rx.try_recv().unwrap(), (args, cwd));

        connection.close().await.unwrap();
        let next = claim_or_forward(&id, secondary(), vec![], String::new()).await.unwrap();
        assert!(matches!(next, Startup::Primary(_)));
    }
}
