import { readFile } from "node:fs/promises";

const indexes = JSON.parse(await readFile("firestore.indexes.json", "utf8"));
const composite = indexes.indexes?.find((index) => index.collectionGroup === "signals"
  && index.fields?.some((field) => field.fieldPath === "targetPeerId")
  && index.fields?.some((field) => field.fieldPath === "expiresAt"));
if (!composite) throw new Error("Missing signals targetPeerId/expiresAt composite index.");

const ttlFields = new Set((indexes.fieldOverrides || [])
  .filter((override) => override.ttl === true)
  .map((override) => `${override.collectionGroup}/${override.fieldPath}`));
for (const required of ["rooms/expiresAt", "participants/lastSeen", "signals/expiresAt"]) {
  if (!ttlFields.has(required)) throw new Error(`Missing Firestore TTL policy for ${required}.`);
}
globalThis.console.log("Firestore indexes and TTL policies are configured.");
