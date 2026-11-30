/**
 * hooks.js — optional hooks a private checkout can add in core/src/local/index.js
 * (beforeStart, afterConfig, findKey). Without that folder every hook does nothing.
 */
let loaded;
async function local() {
  if (loaded === undefined) {
    try { loaded = await import("./local/index.js"); } catch (e) { if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e; loaded = null; }
  }
  return loaded;
}

export async function beforeStart(opts) { const l = await local(); if (l?.beforeStart) await l.beforeStart(opts); }
export async function afterConfig(config) { const l = await local(); if (l?.afterConfig) l.afterConfig(config); }
export async function findKey(name) { const l = await local(); return l?.findKey ? l.findKey(name) : null; }
