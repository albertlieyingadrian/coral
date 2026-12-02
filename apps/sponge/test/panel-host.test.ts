import { afterEach, describe, expect, test } from "bun:test";
import { opensInPanel, openPostAt, type Post } from "../ui/lib.tsx";

/** The page hands the clicked post to OH's drawer. */
const sent: unknown[] = [];
const opened: string[] = [];
const scope = globalThis as unknown as { window?: unknown };
const had = Object.hasOwn(scope, "window");
const was = scope.window;
afterEach(() => {
  sent.length = 0;
  opened.length = 0;
  // Leave the global as it was, without a window property if there was none.
  if (had) scope.window = was;
  else delete scope.window;
});

const page = (inOH: boolean) => {
  scope.window = {
    open: (url: string) => void opened.push(url),
    ...(inOH ? { webkit: { messageHandlers: { sponge: { postMessage: (m: unknown) => void sent.push(m) } } } } : {}),
  };
};
const post = (kind: Post["kind"]) => ({ thread: "t1", kind, title: "Coverage" }) as Post;

describe("opening a post", () => {
  test("in OH, a page or a file post goes to OH with its thread, kind, title and address", () => {
    page(true);
    for (const kind of ["page", "file"] as const) {
      expect(opensInPanel(post(kind))).toBe(true);
      openPostAt(post(kind), `http://127.0.0.1:9/${kind}`);
    }
    expect(sent).toEqual([
      { open: { thread: "t1", kind: "page", title: "Coverage", url: "http://127.0.0.1:9/page" } },
      { open: { thread: "t1", kind: "file", title: "Coverage", url: "http://127.0.0.1:9/file" } },
    ]);
    expect(opened).toEqual([]);
  });

  test("a clicked link post goes to the drawer with its thread and external destination", () => {
    page(true);
    expect(opensInPanel(post("link"))).toBe(true);
    openPostAt(post("link"), "https://example.com/a");
    expect(sent).toEqual([{ open: { thread: "t1", kind: "link", title: "Coverage", url: "https://example.com/a" } }]);
    expect(opened).toEqual([]);
  });

  test("outside OH, every post opens in a window", () => {
    page(false);
    expect(opensInPanel(post("file"))).toBe(false);
    openPostAt(post("file"), "http://127.0.0.1:9/f");
    expect([sent, opened]).toEqual([[], ["http://127.0.0.1:9/f"]]);
  });
});
