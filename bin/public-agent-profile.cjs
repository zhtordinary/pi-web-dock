"use strict";

// This is the public, audited compatibility profile. Keep it separate from the
// Reader application's own dependencies: Pi discovers these packages through
// the user's agent directory, not through the app's node_modules.
const PUBLIC_FULL_PROFILE = Object.freeze([
  Object.freeze({
    name: "@juicesharp/rpiv-ask-user-question",
    version: "2.16.0",
    source: "npm:@juicesharp/rpiv-ask-user-question@2.16.0",
    kind: "plugin",
  }),
  Object.freeze({
    name: "pi-subagents",
    version: "0.90.0",
    source: "npm:pi-subagents@0.90.0",
    kind: "plugin",
  }),
  Object.freeze({
    name: "@juicesharp/rpiv-todo",
    version: "2.16.0",
    source: "npm:@juicesharp/rpiv-todo@2.16.0",
    kind: "plugin",
  }),
  Object.freeze({
    name: "pi-image-generation",
    version: "0.2.2",
    source: "npm:pi-image-generation@0.2.2",
    kind: "plugin",
  }),
  Object.freeze({
    name: "pi-session-recap-title",
    version: "2.0.0",
    source: "npm:pi-session-recap-title@2.0.0",
    kind: "plugin",
  }),
  Object.freeze({
    name: "pi-prompt-suggester",
    version: "0.3.16",
    source: "npm:pi-prompt-suggester@0.3.16",
    kind: "plugin",
  }),
  Object.freeze({
    name: "sharp",
    version: "0.34.5",
    source: "npm:sharp@0.34.5",
    kind: "runtime",
  }),
  Object.freeze({
    name: "undici",
    version: "8.14.1",
    source: "npm:undici@8.14.1",
    kind: "runtime",
  }),
]);

const PUBLIC_PROFILES = Object.freeze({ full: PUBLIC_FULL_PROFILE });

function getPublicProfile(name) {
  const profile = PUBLIC_PROFILES[name];
  if (!profile) throw new Error(`Unknown setup profile: ${name}`);
  return profile;
}

module.exports = { PUBLIC_FULL_PROFILE, PUBLIC_PROFILES, getPublicProfile };
