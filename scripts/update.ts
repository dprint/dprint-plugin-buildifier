/**
 * Checks for a buildtools (github.com/bazel-contrib/buildtools, which
 * buildifier is part of) update. When there is one, it bumps the dependency and
 * runs the checks, but doesn't commit anything. It's run locally by the daily
 * maintenance automation, which does any fixing, the review, the PR and the
 * release itself.
 *
 * A new major version of buildtools has a new module path (ex. `/v11`), so this
 * fails when one is out, since the import paths have to be moved over by hand.
 */
import { $, semver } from "automation";

const moduleMajor = 10;
const modulePath = `github.com/bazel-contrib/buildtools/v${moduleMajor}`;
const rootDirPath = $.path(import.meta.dirname!).parentOrThrow();
const goModPath = rootDirPath.join("go.mod");

const checksPassed = await updateBuildtools();

$.logStep("Checking for a new major version of buildtools...");
const nextMajorVersion = await tryGetLatestVersion(`github.com/bazel-contrib/buildtools/v${moduleMajor + 1}`);
if (nextMajorVersion != null) {
  throw new Error(
    `buildtools ${nextMajorVersion} is out, which has the new module path github.com/bazel-contrib/buildtools/v${
      moduleMajor + 1
    }. Move the imports, go.mod and scripts/update.ts over to it by hand.`,
  );
}
if (!checksPassed) {
  Deno.exit(1);
}

/** Returns whether the checks passed, which they do when there's no update. */
async function updateBuildtools() {
  const currentVersion = getGoModVersion();
  $.logStep("Getting latest version...");
  const latestVersion = await tryGetLatestVersion(modulePath);
  if (latestVersion == null) {
    throw new Error(`Could not find the latest version of ${modulePath} on the Go module proxy.`);
  }
  if (semver.compare(semver.parse(currentVersion), semver.parse(latestVersion)) >= 0) {
    $.log("No new buildtools update found.");
    return true;
  }

  $.log(`Found new version: ${currentVersion} -> ${latestVersion}`);
  const isPatchBump = semver.parse(currentVersion).minor === semver.parse(latestVersion).minor;
  $.logStep("Updating go.mod...");
  // this also raises the go directive when the new version needs a newer Go
  await $`go get ${modulePath}@v${latestVersion}`.cwd(rootDirPath);
  await $`go mod tidy`.cwd(rootDirPath);

  // the plugin has no style options to keep in sync with buildifier, and the
  // tests compare the output with the golden files of the new buildtools
  // version. Fixing a failure, and the commit, PR and release are done by the
  // maintenance automation that runs this script.
  $.logStep("Running checks (vet + test + wasm build + wasm test)...");
  const checks = await runChecks();
  const summary = `Updated buildifier ${currentVersion} -> ${latestVersion} (${isPatchBump ? "patch" : "minor"}).`;
  if (!checks.passed) {
    $.log(checks.output);
    $.logError(`${summary} Checks failed.`);
    return false;
  }
  $.log(`${summary} Checks passed.`);
  return true;
}

// the wasm build and its test are included because that is what actually
// ships, and TinyGo can fail on (or miscompile) code that the Go compiler
// accepts. `inheritPiped` + `captureCombined` streams the output live while also
// capturing it, so a failure can be printed again with the summary.
async function runChecks(): Promise<{ passed: boolean; output: string }> {
  const results = [];
  for (const command of checkCommands()) {
    results.push(await capture(command()));
  }
  const failures = results.filter((r) => r.code !== 0);
  return {
    passed: failures.length === 0,
    output: failures.map((r) => r.combined).join("\n\n"),
  };
}

function capture(command: ReturnType<typeof $>) {
  return command
    .stdout("inheritPiped")
    .stderr("inheritPiped")
    .captureCombined()
    .noThrow();
}

// a function (not a top-level const) so it is hoisted -- `runChecks` is called
// before a const declared down here would be initialized.
function checkCommands() {
  return [
    () => $`go vet ./...`.cwd(rootDirPath),
    () => $`go test ./...`.cwd(rootDirPath),
    () => $`deno run -A ./scripts/build.ts`.cwd(rootDirPath),
    () => $`deno run -A ./scripts/test_wasm.ts`.cwd(rootDirPath),
  ];
}

function getGoModVersion() {
  const match = goModPath.readTextSync().match(/^\s*github\.com\/bazel-contrib\/buildtools\/v\d+ v(\S+)$/m);
  const version = match?.[1];
  if (version == null) {
    throw new Error(`Could not find ${modulePath} version in go.mod.`);
  }
  $.logLight(`Found ${modulePath} version in go.mod:`, version);
  return version;
}

async function tryGetLatestVersion(path: string) {
  const response = await $.request(`https://proxy.golang.org/${path}/@latest`).noThrow();
  if (response.status === 404 || response.status === 410) {
    return undefined;
  }
  if (!response.ok) {
    throw new Error(`Failed to get the latest version of ${path}: ${response.status}`);
  }
  const version = (await response.json() as { Version?: string }).Version?.replace(/^v/, "");
  $.logLight(`Latest ${path} version:`, version);
  return version;
}
