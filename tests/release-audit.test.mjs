import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

function audit(t, content, { changeOriginal = false, kind = "cargo", encoding = "utf8", name = "artifact", symlink, linux = false,
  original = "Copyright 2026 Example contributors <notices@example.com>" } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "mossband-release-audit-"));
  t.after(() => fs.rmSync(folder, { recursive: true }));
  const release = path.join(folder, "release");
  const notices = path.join(folder, "notice-sources");
  fs.mkdirSync(release);
  fs.mkdirSync(notices);
  for (const file of ["audit-artifact.mjs", "email-addresses.mjs"]) {
    fs.copyFileSync(new URL("../scripts/release/" + file, import.meta.url), path.join(release, file));
  }
  const id = createHash("sha256").update(original).digest("hex");
  fs.writeFileSync(path.join(folder, "notices-index.json"), JSON.stringify({ entries: [{ kind, documents: [{ id }] }] }));
  fs.writeFileSync(path.join(notices, "email-notices.json"),
    JSON.stringify({ [id]: changeOriginal ? original + " extra@example.com" : original }));
  const artifact = path.join(folder, name);
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  if (symlink) fs.symlinkSync(symlink, artifact);
  else fs.writeFileSync(artifact, content, encoding);
  const flags = linux ? ["--linux"] : [];
  return spawnSync(process.execPath, [path.join(release, "audit-artifact.mjs"), ...flags, artifact], { encoding: "utf8" });
}

test("only exact complete addresses in indexed third-party originals pass the artifact audit", (t) => {
  assert.equal(audit(t, "<notices@example.com>").status, 0);
  assert.equal(audit(t, "notices@example.com", { encoding: "utf16le" }).status, 0);
  const bigEndianAtOddOffset = Buffer.concat([Buffer.from([1]), Buffer.from("notices@example.com", "utf16le").swap16()]);
  assert.equal(audit(t, bigEndianAtOddOffset).status, 0);
  for (const address of [
    "other@example.com", "other-notices@example.com", "notices+other@example.com",
    "notices@example.com.other", "Notices@example.com",
  ]) {
    const result = audit(t, "<notices@example.com> <" + address + ">");
    assert.equal(result.status, 1, address);
    assert.match(result.stderr, /Potential email address/);
    assert(!result.stderr.includes(address));
  }
  const named = audit(t, "", { name: "other@example.com" });
  assert.equal(named.status, 1);
  assert.match(named.stderr, /in an artifact entry/);
  assert.equal(audit(t, "Contact other@example.com.").status, 1);
  assert.equal(audit(t, "other-notices@example.com", { encoding: "utf16le" }).status, 1);
});

test("an address that begins a line of an original passes in its escaped form", (t) => {
  const original = "Copyright\nnotices@example.com";
  assert.equal(audit(t, JSON.stringify({ text: original }), { original }).status, 0);
  assert.equal(audit(t, "other@example.com", { original }).status, 1);
});

test("a modified original, a project asset, and user home paths fail the audit", (t) => {
  const changed = audit(t, "extra@example.com", { changeOriginal: true });
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /does not match its indexed original/);
  const project = audit(t, "notices@example.com", { kind: "image" });
  assert.equal(project.status, 1);
  assert.match(project.stderr, /does not match its indexed original/);
  for (const home of ["/Users/example/private", "/home/example/private", "C:\\Users\\example\\private"]) {
    const result = audit(t, "notices@example.com " + home);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Potential user home path/);
  }
});

test("Linux package symlinks are allowed and their targets are audited", (t) => {
  const symlink = "usr/bin/agent-office";
  assert.equal(audit(t, "", { symlink, linux: true }).status, 0);
  assert.equal(audit(t, "", { symlink }).status, 1);
  const result = audit(t, "", { symlink: "/home/" + "example/private", linux: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Potential user home path in an artifact entry/);
});

test("only Ubuntu's libraries and copyright files in an AppImage skip the audit", (t) => {
  const personal = "other@example.com /home/" + "example/private";
  for (const name of ["usr/lib/libexample.so.1.2", "usr/lib/x86_64-linux-gnu/gstreamer-1.0/libgstexample.so", "usr/share/doc/example/copyright"]) {
    assert.equal(audit(t, personal, { name: "squashfs-root/" + name, linux: true }).status, 0, name);
    assert.equal(audit(t, personal, { name: "squashfs-root/" + name }).status, 1, name);
    assert.equal(audit(t, personal, { name: "deb/" + name, linux: true }).status, 1, name);
  }
  for (const name of ["usr/bin/agent-office", "usr/lib/Mossband/libexample.so", "usr/lib/Mossband/gstreamer-1.0/libgsttauriasset.so", "usr/lib/Mossband/LICENSE", "usr/lib/notes.txt",
    "usr/share/doc/example/readme", "usr/share/applications/Mossband.desktop", "AppRun"]) {
    assert.equal(audit(t, personal, { name: "squashfs-root/" + name, linux: true }).status, 1, name);
  }
});
