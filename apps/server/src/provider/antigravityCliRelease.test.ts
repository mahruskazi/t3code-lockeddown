import { describe, expect, it } from "@effect/vitest";
import {
  antigravityCliTarget,
  parseAntigravityCliRelease,
  pinnedAntigravityCliRelease,
} from "./antigravityCliRelease.ts";

const manifest = {
  version: "1.5.7",
  url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.7-123/darwin-arm/cli_mac_arm64.tar.gz",
  sha512: "a".repeat(128),
};

describe("Antigravity CLI release manifests", () => {
  it.each([
    ["darwin", "arm64", false, "darwin_arm64", "darwin-arm/cli_mac_arm64.tar.gz"],
    ["linux", "x64", false, "linux_amd64", "linux-x64/cli_linux_x64.tar.gz"],
    ["linux", "x64", true, "linux_amd64_musl", "linux-x64-musl/cli_linux_x64_musl.tar.gz"],
    ["win32", "x64", false, "windows_amd64", "windows-x64/cli_windows_x64.exe"],
  ] as const)("selects Google's %s-%s release (musl %s)", (platform, arch, musl, target, file) => {
    expect(antigravityCliTarget(platform, arch, musl)).toBe(target);
    expect(
      parseAntigravityCliRelease(
        {
          ...manifest,
          url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.7-123/${file}`,
        },
        platform,
        arch,
        musl,
      ),
    ).toMatchObject({
      version: "1.5.7",
      format: platform === "win32" ? "executable" : "tar.gz",
      executable: { name: platform === "win32" ? "agy.exe" : "antigravity" },
    });
  });

  it.each([
    { sha512: "invalid" },
    { url: manifest.url.replace("storage.googleapis.com", "storage.googleapis.com.evil.test") },
    { url: manifest.url.replace("darwin-arm", "linux-arm") },
  ])("rejects invalid or mismatched release metadata: %j", (change) => {
    expect(parseAntigravityCliRelease({ ...manifest, ...change }, "darwin", "arm64")).toBeNull();
  });
});

// [fork:lockdown] Tripwire: every supported target has a pinned release, so the live layer never
// reads the update manifest to decide what to install.
it.each([
  ["linux", "x64", false],
  ["linux", "arm64", false],
  ["linux", "x64", true],
  ["linux", "arm64", true],
  ["darwin", "arm64", false],
  ["darwin", "x64", false],
  ["win32", "x64", false],
  ["win32", "arm64", false],
] as const)("pins the Antigravity CLI release for %s-%s (musl %s)", (platform, arch, musl) => {
  const pinned = pinnedAntigravityCliRelease(platform, arch, musl);
  expect(pinned?.version).toBe("1.5.7");
  expect(pinned?.sha512).toMatch(/^[a-f0-9]{128}$/u);
});
