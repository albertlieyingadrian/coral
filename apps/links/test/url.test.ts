import { describe, expect, test } from "bun:test";
import { scrubText } from "../src/scrub.ts";
import { canonicalize, classify, findUrls, noiseReason } from "../src/url.ts";
import { OWNER } from "./fixture.ts";

describe("canonicalize", () => {
  test("ignores what does not change the page", () => {
    const a = canonicalize("https://WWW.Example.org:443/docs/?b=2&a=1&utm_source=x#intro")!;
    const b = canonicalize("http://example.org/docs?a=1&b=2&fbclid=123")!;
    expect(a.key).toBe(b.key);
    expect(a.key).toBe("https://example.org/docs?a=1&b=2");
    expect(a.url).toBe("https://www.example.org/docs?b=2&a=1#intro");
    expect(a.host).toBe("example.org");
  });

  test("rejects templates and non-web addresses", () => {
    for (const raw of ["https://api.example.org/${id}", "https://x.org/{owner}/repo", "ftp://example.org/file", "https://intranet/page", "https://x.org/%7Bid%7D"])
      expect(canonicalize(raw)).toBeNull();
    expect(canonicalize("http://localhost:3000/admin")?.host).toBe("localhost");
  });

  test("replaces credentials in the query, user info, webhook paths and fragments", () => {
    const cases: [string, string][] = [
      ["https://api.demo.io/v1?city=oslo&token=supersecretvalue123", "supersecretvalue123"],
      ["https://deploy:hunter2pass@git.demo.io/repo.git", "hunter2pass"],
      ["https://hooks.slack.com/services/T0AAAAAAA/B0BBBBBBB/shortSlackSecret1", "shortSlackSecret1"],
      ["https://discord.com/api/webhooks/123456/abcDEF123456", "abcDEF123456"],
      ["https://api.telegram.org/bot123456:AAEhBP0av28F3Kq/getUpdates", "AAEhBP0av28F3Kq"],
      ["https://app.demo.io/done#access_token=fragSecretValue999&expires=3600", "fragSecretValue999"],
      ["https://demo.vercel.app/?_vercel_share=VercelShareSecret12345", "VercelShareSecret12345"],
      ["https://bucket.s3.amazonaws.com/f.pdf?X-Amz-Signature=abcdef0123456789&X-Amz-Credential=AKIAXXXX", "abcdef0123456789"],
      ["https://demo.io/reset-password/Zx81kLmQ0pR4sT7uV2wX5yZ8", "Zx81kLmQ0pR4sT7uV2wX5yZ8"],
    ];
    for (const [raw, secret] of cases) {
      const c = canonicalize(raw)!;
      expect(c.secret).toBe(true);
      expect(c.url).not.toContain(secret);
      expect(c.key).not.toContain(secret);
    }
  });

  test("marks addresses that do something when opened", () => {
    expect(canonicalize("https://news.demo.io/unsubscribe?u=1")!.action).toBe(true);
    expect(canonicalize("https://checkout.stripe.com/c/pay/cs_test_a1")!.action).toBe(true);
    expect(canonicalize("https://demo.io/blog/verify-your-assumptions")!.action).toBe(false);
  });
});

describe("findUrls", () => {
  test("trims sentence punctuation and reads Markdown labels", () => {
    const found = findUrls("See [the guide](https://bun.sh/docs/api/sqlite), and (https://sqlite.org/wal.html). Also https://en.wikipedia.org/wiki/Foo_(bar).");
    expect(found.map((f) => f.raw)).toEqual(["https://bun.sh/docs/api/sqlite", "https://sqlite.org/wal.html", "https://en.wikipedia.org/wiki/Foo_(bar)"]);
    expect(found[0]!.label).toBe("the guide");
  });
});

describe("titles made from the address", () => {
  const label = (raw: string) => classify(canonicalize(raw)!, OWNER).label;
  test("keep the part of the query that names the page, and drop a lone slash", () => {
    expect(label("https://www.youtube.com/watch?v=Kp7wZ2rN4xA&utm_source=share")).toBe("youtube.com/watch?v=Kp7wZ2rN4xA");
    expect(label("https://www.youtube.com/watch?v=Qd3kT9mWv2s")).not.toBe(label("https://www.youtube.com/watch?v=Kp7wZ2rN4xA"));
    expect(label("https://news.ycombinator.com/item?id=1")).toBe("news.ycombinator.com/item?id=1");
    expect(label("https://crdt.tech/")).toBe("crdt.tech");
  });
});

describe("classify and noise", () => {
  const kind = (raw: string) => {
    const c = canonicalize(raw)!;
    const k = classify(c, OWNER);
    return { kind: k.kind, own: k.own, noise: noiseReason(k, c) };
  };
  test("separates own work from reading", () => {
    expect(kind("https://github.com/demo-owner/app/pull/42")).toEqual({ kind: "pr", own: true, noise: "own GitHub work" });
    expect(kind("https://github.com/oven-sh/bun/pull/42")).toEqual({ kind: "pr", own: false, noise: null });
    expect(kind("https://github.com/demo-owner/app/actions/runs/1").noise).toBe("ci");
    expect(kind("https://blog.demo-owner.dev/post").noise).toBe("own site");
    expect(kind("https://demo-git-main.vercel.app/").noise).toBe("preview");
    expect(kind("http://localhost:3000/").noise).toBe("local");
    expect(kind("https://www.w3.org/2000/svg").noise).toBe("namespace");
    expect(kind("https://arxiv.org/abs/2401.00001")).toEqual({ kind: "paper", own: false, noise: null });
    expect(kind("https://news.ycombinator.com/item?id=1").kind).toBe("discussion");
    expect(kind("https://www.youtube.com/watch?v=x").kind).toBe("video");
    expect(kind("https://api.demo.io/v1?token=abc123456").noise).toBe("carries a credential");
  });
});

describe("scrubText", () => {
  test("removes credentials from free text", () => {
    const text = [
      "key sk-ant-api03-q8Wd2LmN4pR7sT1vX9yZ3aB5cD6eF0gH2jK4mN6pQ8rS",
      "gh ghp_1a2B3c4D5e6F7g8H9i0J1k2L3m4N5o6P7q8R",
      "stripe sk_live_51HxAbCdEfGhIjKlMn",
      "aws AKIAIOSFODNN7EXAMPLE",
      "Authorization: Bearer abcdefghijklmnop1234567890",
      "password=correcthorsebattery",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1rwW1gFWFOEjXk",
      "random Qm9vT2xLc3RyaW5nV2l0aE1peGVkQ2FzZTEyMzQ1Ng",
      "url https://deploy:hunter2pass@git.demo.io/repo.git",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const out = scrubText(text);
    for (const secret of ["q8Wd2LmN4pR7", "1a2B3c4D5e6F", "51HxAbCdEf", "AKIAIOSFODNN7EXAMPLE", "abcdefghijklmnop1234567890", "correcthorsebattery", "dBjftJeZ4CVPmB92", "Qm9vT2xLc3RyaW5n", "hunter2pass", "MIIEow"])
      expect(out).not.toContain(secret);
    expect(out).toContain("https://git.demo.io/repo.git");
  });

  test("keeps ordinary words, hashes and paths", () => {
    const text = "commit 3f786850e387550fdab836ed7e6dc881de23001b in src/components/ReadingList.tsx";
    expect(scrubText(text)).toBe(text);
  });
});
