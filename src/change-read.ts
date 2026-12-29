import type { Scope } from "./changes-notes";

const storage = "mossband.changes.read.1";
const limit = 32_768;
interface FileVersion { path: string; version: string | null }

export class ReadFiles {
  private marks = new Map<string, string>();

  constructor() {
    try {
      const saved = localStorage.getItem(storage);
      if (saved && saved.length <= limit) {
        const entries = JSON.parse(saved);
        if (Array.isArray(entries) && entries.every((e) => Array.isArray(e) && e.length === 2
          && e.every((s) => typeof s === "string"))) this.marks = new Map(entries);
      }
    } catch { /* Marks can still be used in this window. */ }
  }

  has(room: string, scope: Scope, file: FileVersion) {
    return !!file.version && this.marks.get(`${room}.${scope}.${file.path}`) === file.version;
  }

  toggle(room: string, scope: Scope, file: FileVersion) {
    if (!file.version) return;
    const key = `${room}.${scope}.${file.path}`;
    if (this.has(room, scope, file)) this.marks.delete(key);
    else this.marks.set(key, file.version);
    this.save();
  }

  refresh(room: string, scope: Scope, files: FileVersion[], partial: boolean) {
    if (!this.marks.size) return;
    const prefix = `${room}.${scope}.`;
    const versions = new Map(files.map((file) => [prefix + file.path, file.version]));
    const count = this.marks.size;
    for (const [key, version] of this.marks) {
      if (key.startsWith(prefix) && (!partial || versions.has(key)) && versions.get(key) !== version) this.marks.delete(key);
    }
    if (this.marks.size !== count) this.save();
  }

  private save() {
    let saved = JSON.stringify([...this.marks]);
    while (saved.length > limit) {
      this.marks.delete(this.marks.keys().next().value!);
      saved = JSON.stringify([...this.marks]);
    }
    try { localStorage.setItem(storage, saved); } catch { /* Window only. */ }
  }
}
