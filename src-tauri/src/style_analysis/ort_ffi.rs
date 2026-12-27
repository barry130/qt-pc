//! Minimal dynamic ONNX Runtime C API bindings for the 1.28.2 runtime bundled with sherpa-onnx 2.0.4.

#![allow(clippy::missing_safety_doc)]

use libloading::Library;
use std::ffi::{CStr, CString, c_char, c_void};
use std::path::Path;

const ORT_API_VERSION: u32 = 28;
const ORT_ENABLE_ALL: i32 = 99;
const ORT_ARENA_ALLOCATOR: i32 = 1;
const ORT_MEM_TYPE_DEFAULT: i32 = 0;
const ORT_TENSOR_ELEMENT_DATA_TYPE_FLOAT: i32 = 1;
const ORT_API_FUNCTION_COUNT: usize = 101;

#[cfg(windows)]
type OrtChar = u16;
#[cfg(not(windows))]
type OrtChar = c_char;

#[repr(C)]
struct OrtApi {
    _opaque: [u8; 0],
}

#[repr(C)]
struct OrtApiBase {
    get_api: Option<unsafe extern "system" fn(u32) -> *const OrtApi>,
    get_version_string: Option<unsafe extern "system" fn() -> *const c_char>,
}

type OrtStatus = c_void;
type OrtEnv = c_void;
type OrtSession = c_void;
type OrtSessionOptions = c_void;
type OrtMemoryInfo = c_void;
type OrtValue = c_void;
type OrtTensorTypeAndShapeInfo = c_void;

type OrtGetApiBaseFn = unsafe extern "system" fn() -> *const OrtApiBase;
type GetErrorMessageFn = unsafe extern "system" fn(*const OrtStatus) -> *const c_char;
type ReleaseStatusFn = unsafe extern "system" fn(*mut OrtStatus);
type CreateEnvFn =
    unsafe extern "system" fn(i32, *const c_char, *mut *mut OrtEnv) -> *mut OrtStatus;
type CreateSessionOptionsFn =
    unsafe extern "system" fn(*mut *mut OrtSessionOptions) -> *mut OrtStatus;
type SetGraphOptimizationLevelFn =
    unsafe extern "system" fn(*mut OrtSessionOptions, i32) -> *mut OrtStatus;
type SetNumThreadsFn =
    unsafe extern "system" fn(*mut OrtSessionOptions, i32) -> *mut OrtStatus;
type CreateSessionFn = unsafe extern "system" fn(
    *mut OrtEnv,
    *const OrtChar,
    *mut OrtSessionOptions,
    *mut *mut OrtSession,
) -> *mut OrtStatus;
type CreateCpuMemoryInfoFn =
    unsafe extern "system" fn(i32, i32, *mut *mut OrtMemoryInfo) -> *mut OrtStatus;
type CreateTensorWithDataFn = unsafe extern "system" fn(
    *const OrtMemoryInfo,
    *mut c_void,
    usize,
    *const i64,
    usize,
    i32,
    *mut *mut OrtValue,
) -> *mut OrtStatus;
type RunFn = unsafe extern "system" fn(
    *mut OrtSession,
    *const c_void,
    *const *const c_char,
    *const *const OrtValue,
    usize,
    *const *const c_char,
    usize,
    *mut *mut OrtValue,
) -> *mut OrtStatus;
type GetTensorTypeAndShapeFn =
    unsafe extern "system" fn(*const OrtValue, *mut *mut OrtTensorTypeAndShapeInfo) -> *mut OrtStatus;
type GetTensorShapeElementCountFn =
    unsafe extern "system" fn(*const OrtTensorTypeAndShapeInfo, *mut usize) -> *mut OrtStatus;
type GetTensorMutableDataFn =
    unsafe extern "system" fn(*mut OrtValue, *mut *mut c_void) -> *mut OrtStatus;
type ReleaseEnvFn = unsafe extern "system" fn(*mut OrtEnv);
type ReleaseMemoryInfoFn = unsafe extern "system" fn(*mut OrtMemoryInfo);
type ReleaseSessionFn = unsafe extern "system" fn(*mut OrtSession);
type ReleaseValueFn = unsafe extern "system" fn(*mut OrtValue);
type ReleaseTensorTypeAndShapeInfoFn =
    unsafe extern "system" fn(*mut OrtTensorTypeAndShapeInfo);
type ReleaseSessionOptionsFn = unsafe extern "system" fn(*mut OrtSessionOptions);

pub struct DiscogsOrtSession {
    _library: Library,
    env: *mut OrtEnv,
    session: *mut OrtSession,
    memory_info: *mut OrtMemoryInfo,
    get_error_message: GetErrorMessageFn,
    release_status: ReleaseStatusFn,
    create_tensor_with_data: CreateTensorWithDataFn,
    run: RunFn,
    get_tensor_type_and_shape: GetTensorTypeAndShapeFn,
    get_tensor_shape_element_count: GetTensorShapeElementCountFn,
    get_tensor_mutable_data: GetTensorMutableDataFn,
    release_env: ReleaseEnvFn,
    release_memory_info: ReleaseMemoryInfoFn,
    release_session: ReleaseSessionFn,
    release_value: ReleaseValueFn,
    release_tensor_type_and_shape_info: ReleaseTensorTypeAndShapeInfoFn,
}

unsafe impl Send for DiscogsOrtSession {}

impl DiscogsOrtSession {
    pub fn load(runtime_path: &Path, model_path: &Path) -> Result<Self, String> {
        if !runtime_path.is_file() {
            return Err(format!(
                "ONNX Runtime 运行库不存在：{}",
                runtime_path.display()
            ));
        }
        if !model_path.is_file() {
            return Err(format!("Discogs-EffNet 模型不存在：{}", model_path.display()));
        }

        let library = unsafe {
            #[cfg(windows)]
            {
                use libloading::os::windows::{
                    Library as OsLibrary, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
                };
                let os = OsLibrary::load_with_flags(
                    runtime_path,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
                )
                .map_err(|error| format!("加载 ONNX Runtime 失败：{error}"))?;
                Library::from(os)
            }
            #[cfg(not(windows))]
            {
                Library::new(runtime_path)
                    .map_err(|error| format!("加载 ONNX Runtime 失败：{error}"))?
            }
        };

        let get_api_base: OrtGetApiBaseFn = unsafe {
            *library
                .get(b"OrtGetApiBase\0")
                .map_err(|error| format!("ONNX Runtime 缺少 OrtGetApiBase：{error}"))?
        };
        let api_base = unsafe { get_api_base() };
        if api_base.is_null() {
            return Err("ONNX Runtime API 基址为空".into());
        }
        let api = unsafe {
            (*api_base)
                .get_api
                .ok_or_else(|| "ONNX Runtime GetApi 函数不可用".to_owned())?(ORT_API_VERSION)
        };
        if api.is_null() {
            return Err(format!(
                "ONNX Runtime 不支持 C API 版本 {ORT_API_VERSION}"
            ));
        }

        let get_error_message = unsafe { api_fn::<GetErrorMessageFn>(api, 2)? };
        let release_status = unsafe { api_fn::<ReleaseStatusFn>(api, 93)? };
        let create_env = unsafe { api_fn::<CreateEnvFn>(api, 3)? };
        let create_session_options = unsafe { api_fn::<CreateSessionOptionsFn>(api, 10)? };
        let set_graph_optimization_level =
            unsafe { api_fn::<SetGraphOptimizationLevelFn>(api, 23)? };
        let set_intra_op_num_threads = unsafe { api_fn::<SetNumThreadsFn>(api, 24)? };
        let set_inter_op_num_threads = unsafe { api_fn::<SetNumThreadsFn>(api, 25)? };
        let create_session = unsafe { api_fn::<CreateSessionFn>(api, 7)? };
        let create_cpu_memory_info = unsafe { api_fn::<CreateCpuMemoryInfoFn>(api, 69)? };
        let create_tensor_with_data = unsafe { api_fn::<CreateTensorWithDataFn>(api, 49)? };
        let run = unsafe { api_fn::<RunFn>(api, 9)? };
        let get_tensor_type_and_shape =
            unsafe { api_fn::<GetTensorTypeAndShapeFn>(api, 65)? };
        let get_tensor_shape_element_count =
            unsafe { api_fn::<GetTensorShapeElementCountFn>(api, 64)? };
        let get_tensor_mutable_data = unsafe { api_fn::<GetTensorMutableDataFn>(api, 51)? };
        let release_env = unsafe { api_fn::<ReleaseEnvFn>(api, 92)? };
        let release_memory_info = unsafe { api_fn::<ReleaseMemoryInfoFn>(api, 94)? };
        let release_session = unsafe { api_fn::<ReleaseSessionFn>(api, 95)? };
        let release_value = unsafe { api_fn::<ReleaseValueFn>(api, 96)? };
        let release_tensor_type_and_shape_info =
            unsafe { api_fn::<ReleaseTensorTypeAndShapeInfoFn>(api, 99)? };
        let release_session_options =
            unsafe { api_fn::<ReleaseSessionOptionsFn>(api, 100)? };

        let mut env = std::ptr::null_mut();
        let log_id = CString::new("qt-discogs-effnet").expect("static log id");
        let status = unsafe { create_env(2, log_id.as_ptr(), &mut env) };
        check_status(status, get_error_message, release_status)?;

        let mut options = std::ptr::null_mut();
        let status = unsafe { create_session_options(&mut options) };
        if let Err(error) = check_status(status, get_error_message, release_status) {
            unsafe { release_env(env) };
            return Err(error);
        }
        for status in [
            unsafe { set_graph_optimization_level(options, ORT_ENABLE_ALL) },
            unsafe { set_intra_op_num_threads(options, 2) },
            unsafe { set_inter_op_num_threads(options, 1) },
        ] {
            if let Err(error) = check_status(status, get_error_message, release_status) {
                unsafe {
                    release_session_options(options);
                    release_env(env);
                }
                return Err(error);
            }
        }

        let mut session = std::ptr::null_mut();
        let session_status = match create_session_from_path(
            create_session,
            env,
            model_path,
            options,
            &mut session,
        ) {
            Ok(status) => status,
            Err(error) => {
                unsafe {
                    release_session_options(options);
                    release_env(env);
                }
                return Err(error);
            }
        };
        unsafe { release_session_options(options) };
        if let Err(error) = check_status(session_status, get_error_message, release_status) {
            unsafe { release_env(env) };
            return Err(error);
        }

        let mut memory_info = std::ptr::null_mut();
        let status = unsafe {
            create_cpu_memory_info(
                ORT_ARENA_ALLOCATOR,
                ORT_MEM_TYPE_DEFAULT,
                &mut memory_info,
            )
        };
        if let Err(error) = check_status(status, get_error_message, release_status) {
            unsafe {
                release_session(session);
                release_env(env);
            }
            return Err(error);
        }

        Ok(Self {
            _library: library,
            env,
            session,
            memory_info,
            get_error_message,
            release_status,
            create_tensor_with_data,
            run,
            get_tensor_type_and_shape,
            get_tensor_shape_element_count,
            get_tensor_mutable_data,
            release_env,
            release_memory_info,
            release_session,
            release_value,
            release_tensor_type_and_shape_info,
        })
    }

    pub fn infer_activations(
        &self,
        input: &mut [f32],
        shape: &[i64],
        expected_output_elements: usize,
    ) -> Result<Vec<f32>, String> {
        if input.is_empty() || shape.is_empty() || expected_output_elements == 0 {
            return Err("Discogs-EffNet 输入为空".into());
        }
        let declared_elements = shape
            .iter()
            .try_fold(1usize, |product, dim| {
                usize::try_from(*dim).ok().and_then(|size| product.checked_mul(size))
            })
            .ok_or_else(|| "Discogs-EffNet 输入维度无效".to_owned())?;
        if declared_elements != input.len() {
            return Err("Discogs-EffNet 输入维度与数据长度不匹配".into());
        }

        let input_name = CString::new("melspectrogram").expect("static input name");
        let output_name = CString::new("activations").expect("static output name");
        let input_names = [input_name.as_ptr()];
        let output_names = [output_name.as_ptr()];
        let mut input_value = std::ptr::null_mut();
        let mut output_value = std::ptr::null_mut();
        let mut output_shape_info = std::ptr::null_mut();
        let input_shape = shape.to_vec();

        let status = unsafe {
            (self.create_tensor_with_data)(
                self.memory_info,
                input.as_mut_ptr().cast(),
                std::mem::size_of_val(input),
                input_shape.as_ptr(),
                input_shape.len(),
                ORT_TENSOR_ELEMENT_DATA_TYPE_FLOAT,
                &mut input_value,
            )
        };
        check_status(status, self.get_error_message, self.release_status)?;
        let input_values: [*const OrtValue; 1] = [input_value.cast_const()];

        let status = unsafe {
            (self.run)(
                self.session,
                std::ptr::null(),
                input_names.as_ptr(),
                input_values.as_ptr(),
                input_values.len(),
                output_names.as_ptr(),
                output_names.len(),
                &mut output_value,
            )
        };
        unsafe { (self.release_value)(input_value) };
        if let Err(error) = check_status(status, self.get_error_message, self.release_status) {
            if !output_value.is_null() {
                unsafe { (self.release_value)(output_value) };
            }
            return Err(error);
        }
        if output_value.is_null() {
            return Err("ONNX Runtime 未返回 Discogs 曲风预测".into());
        }

        let status = unsafe {
            (self.get_tensor_type_and_shape)(output_value, &mut output_shape_info)
        };
        if let Err(error) = check_status(status, self.get_error_message, self.release_status) {
            unsafe { (self.release_value)(output_value) };
            return Err(error);
        }

        let mut output_elements = 0usize;
        let status = unsafe {
            (self.get_tensor_shape_element_count)(output_shape_info, &mut output_elements)
        };
        unsafe { (self.release_tensor_type_and_shape_info)(output_shape_info) };
        if let Err(error) = check_status(status, self.get_error_message, self.release_status) {
            unsafe { (self.release_value)(output_value) };
            return Err(error);
        }
        if output_elements != expected_output_elements {
            unsafe { (self.release_value)(output_value) };
            return Err(format!(
                "Discogs-EffNet 输出维度不符：预期 {expected_output_elements}，实际 {output_elements}"
            ));
        }

        let mut output_data = std::ptr::null_mut();
        let status = unsafe { (self.get_tensor_mutable_data)(output_value, &mut output_data) };
        if let Err(error) = check_status(status, self.get_error_message, self.release_status) {
            unsafe { (self.release_value)(output_value) };
            return Err(error);
        }
        if output_data.is_null() {
            unsafe { (self.release_value)(output_value) };
            return Err("Discogs-EffNet 输出数据为空".into());
        }

        let values = unsafe {
            std::slice::from_raw_parts(output_data.cast::<f32>(), output_elements).to_vec()
        };
        unsafe { (self.release_value)(output_value) };
        if values.iter().any(|value| !value.is_finite()) {
            return Err("Discogs-EffNet 输出包含非有限数值".into());
        }
        Ok(values)
    }
}

impl Drop for DiscogsOrtSession {
    fn drop(&mut self) {
        unsafe {
            if !self.session.is_null() {
                (self.release_session)(self.session);
                self.session = std::ptr::null_mut();
            }
            if !self.memory_info.is_null() {
                (self.release_memory_info)(self.memory_info);
                self.memory_info = std::ptr::null_mut();
            }
            if !self.env.is_null() {
                (self.release_env)(self.env);
                self.env = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(windows)]
fn create_session_from_path(
    create_session: CreateSessionFn,
    env: *mut OrtEnv,
    model_path: &Path,
    options: *mut OrtSessionOptions,
    output: *mut *mut OrtSession,
) -> Result<*mut OrtStatus, String> {
    use std::os::windows::ffi::OsStrExt;
    let wide_path = model_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    Ok(unsafe {
        create_session(env, wide_path.as_ptr(), options, output)
    })
}

#[cfg(not(windows))]
fn create_session_from_path(
    create_session: CreateSessionFn,
    env: *mut OrtEnv,
    model_path: &Path,
    options: *mut OrtSessionOptions,
    output: *mut *mut OrtSession,
) -> Result<*mut OrtStatus, String> {
    let path = model_path.to_string_lossy();
    let encoded = CString::new(path.as_bytes())
        .map_err(|_| "模型路径包含不支持的空字符".to_owned())?;
    Ok(unsafe { create_session(env, encoded.as_ptr(), options, output) })
}

unsafe fn api_fn<T: Copy>(api: *const OrtApi, index: usize) -> Result<T, String> {
    if index >= ORT_API_FUNCTION_COUNT {
        return Err(format!("ONNX Runtime API 索引越界：{index}"));
    }
    // OrtApi 的 C 函数表由 GetApi(28) 返回，调用方负责选择与索引对应的签名。
    let function = unsafe { *api.cast::<*const c_void>().add(index) };
    if function.is_null() {
        return Err(format!("ONNX Runtime API 函数不可用：{index}"));
    }
    if std::mem::size_of::<T>() != std::mem::size_of_val(&function) {
        return Err("ONNX Runtime 函数指针大小不匹配".into());
    }
    Ok(unsafe { std::mem::transmute_copy(&function) })
}

fn check_status(
    status: *mut OrtStatus,
    get_error_message: GetErrorMessageFn,
    release_status: ReleaseStatusFn,
) -> Result<(), String> {
    if status.is_null() {
        return Ok(());
    }
    let message = unsafe {
        let ptr = get_error_message(status);
        if ptr.is_null() {
            "未知 ONNX Runtime 错误".to_owned()
        } else {
            CStr::from_ptr(ptr).to_string_lossy().into_owned()
        }
    };
    unsafe { release_status(status) };
    Err(format!("ONNX Runtime 推理失败：{message}"))
}
