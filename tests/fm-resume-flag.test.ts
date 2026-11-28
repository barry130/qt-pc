// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  readLiveFmSession, readResumeFlag, readResumeStash, RESUME_ON_RESTART_KEY,
  writeLiveFmSession, writeResumeFlag, writeResumeStash, type LiveFmSession,
} from "@/lib/fm-resume-flag";

const session: LiveFmSession = {
  usedKeys: ["local:first", "local:second"], queueRevision: 7, taste: "explore",
  exhausted: false, restorePlayMode: "random", account: null,
};
const persistedKey = `${RESUME_ON_RESTART_KEY}.session.v1`;
const legacyKey = `${RESUME_ON_RESTART_KEY}.live`;

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("FM session persistence", () => {
  it("keeps the FM session and original playlist when the previous window storage is gone", () => {
    const stash = { queue: [{ id: "original" }], index: 0, positionMs: 12000 };
    writeLiveFmSession(session);
    writeResumeStash(stash);
    writeResumeFlag(true);
    window.sessionStorage.clear();
    expect(readLiveFmSession()).toEqual(session);
    expect(readResumeStash()).toEqual(stash);
    expect(readResumeFlag()).toBe(true);
  });

  it("migrates a legacy window checkpoint on the next accepted FM state", () => {
    window.sessionStorage.setItem(legacyKey, JSON.stringify(session));
    expect(readLiveFmSession()).toEqual(session);
    writeLiveFmSession({ ...session, queueRevision: 1 });
    window.sessionStorage.clear();
    expect(readLiveFmSession()).toEqual({ ...session, queueRevision: 1 });
  });

  it("explicit exit clears persistent and legacy session records", () => {
    writeLiveFmSession(session);
    writeResumeStash({ queue: [{ id: "original" }] });
    writeResumeFlag(true);
    window.sessionStorage.setItem(legacyKey, JSON.stringify(session));
    writeResumeFlag(false);
    expect(readLiveFmSession()).toBeNull();
    expect(readResumeStash()).toBeNull();
    expect(readResumeFlag()).toBe(false);
    expect(window.localStorage.getItem(persistedKey)).toBeNull();
    expect(window.sessionStorage.getItem(legacyKey)).toBeNull();
  });

  it.each([
    "{broken", "null", JSON.stringify({ ...session, queueRevision: -1 }),
    JSON.stringify({ ...session, usedKeys: [1] }), JSON.stringify({ ...session, taste: "invalid" }),
  ])("rejects damaged persistent session data: %s", raw => {
    window.localStorage.setItem(persistedKey, raw);
    expect(readLiveFmSession()).toBeNull();
  });
});
