export const PLAYWEFT_VERSION = "0.1.0";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-V")) {
    console.log(`Version ${PLAYWEFT_VERSION}`);
    process.exit(0);
  }
}
