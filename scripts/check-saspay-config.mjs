/**
 * Vérification de configuration SasPay — lecture seule, sans jamais afficher
 * la valeur des secrets. Usage : npm run check:saspay
 */
import fs from "node:fs";
import path from "node:path";

const envFile = path.join(process.cwd(), ".env.local");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[match[1]] = value;
  }
}

const problems = [];
const key = (process.env.SASPAY_API_KEY || "").trim();
const webhookSecret = (process.env.SASPAY_WEBHOOK_SECRET || "").trim();
const appUrl = (process.env.APP_URL || "").trim();

const mode = key.startsWith("sk_live_")
  ? "live"
  : key.startsWith("sk_test_")
    ? "test"
    : key
      ? "format invalide"
      : "absente";
console.log(`SASPAY_API_KEY        : ${key ? `présente (mode ${mode}, ${key.length} chars)` : "ABSENTE"}`);
if (!key || mode === "format invalide") problems.push("SASPAY_API_KEY absente ou mal formée");

console.log(
  `SASPAY_WEBHOOK_SECRET : ${webhookSecret ? `présent (${webhookSecret.length} chars)` : "ABSENT"}`
);
if (webhookSecret.length < 16) problems.push("SASPAY_WEBHOOK_SECRET trop court");

console.log(`APP_URL               : ${appUrl || "ABSENT"}`);
const isLocalUrl = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(appUrl);
if ((!/^https:\/\//.test(appUrl) && !isLocalUrl) || appUrl.endsWith("/")) {
  problems.push("APP_URL doit être https:// sans slash final (http://localhost autorisé en dev)");
}
if (mode === "live" && isLocalUrl) {
  console.log("Attention : clé live dans un environnement local — aucun paiement de test.");
}

if (key && mode !== "format invalide") {
  try {
    const res = await fetch("https://api.saspay.me/api/v1/pricing/my-rates/", {
      headers: { Authorization: `Bearer ${key}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    // Never print the body: it belongs to the provider account.
    console.log(`GET /pricing/my-rates/: HTTP ${res.status} (${mode})`);
    if (res.status === 401) problems.push("clé SasPay refusée par l'API (401)");
    else if (!res.ok) problems.push(`API SasPay a répondu HTTP ${res.status}`);
  } catch {
    problems.push("API SasPay injoignable depuis cet environnement");
  }
}

if (problems.length) {
  console.error(`\n${problems.length} problème(s) :`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
} else {
  console.log("\nConfiguration SasPay valide. Rappel : un seul webhook actif, transaction.success.");
}
