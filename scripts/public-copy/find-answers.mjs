/**
 * Looks for our questions and answers in every version of every text file, and in the commit messages.
 * Usage: node find-answers.mjs <repository to search> <commit range> [repository that has the questions]
 * Ends with 1 when it finds something.
 */
import { spawnSync } from "node:child_process";

const [searched, range, source = searched] = process.argv.slice(2);
const PICTURES = /\.(png|gif|jpe?g|webp|mp3|mp4|webm|woff2?|ico|bundle)$/i;
const FIRST_WORDS = 5;

function git(repo, args, input) {
  const { status, stdout, stderr } = spawnSync("git", ["-C", repo, ...args], { input, maxBuffer: 2 ** 32 });
  if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
  return stdout;
}

/** [name, content] of each object, in one go. */
function* readObjects(repo, objects) {
  const all = git(repo, ["cat-file", "--batch"], objects.map(([id]) => id).join("\n"));
  let at = 0;
  for (const [, name] of objects) {
    const lineEnd = all.indexOf(10, at);
    const [, type, size] = all.toString("utf8", at, lineEnd).split(" ");
    at = lineEnd + 1 + Number(size) + 1;
    if (type === "blob") yield [name, all.toString("utf8", lineEnd + 1, at - 1)];
  }
}

function objectsIn(repo, commits, paths = []) {
  return git(repo, ["rev-list", "--objects", ...commits.split(" "), "--", ...paths])
    .toString()
    .split("\n")
    .filter((line) => line.includes(" "))
    .map((line) => [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)]);
}

const wordsOf = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const questions = new Map();
function collect(value) {
  if (Array.isArray(value)) value.forEach(collect);
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      if (["questionText", "promptText"].includes(key) && typeof inner === "string") {
        const words = wordsOf(inner);
        const start = words.slice(0, FIRST_WORDS).join(" ");
        if (words.length > FIRST_WORDS) questions.set(start, (questions.get(start) ?? new Set()).add(words.join(" ")));
      } else collect(inner);
    }
  }
}
const dataPaths = ["src/data/trivia/prompts.json", "data/trivia-drafts"];
for (const [name, text] of readObjects(source, objectsIn(source, "HEAD", dataPaths))) {
  if (name.endsWith(".json")) collect(JSON.parse(text));
}
const known = [...questions.values()].reduce((sum, set) => sum + set.size, 0);
if (known < 200) throw new Error(`Only ${known} questions are known. The check would prove nothing.`);

function questionsIn(text) {
  const words = wordsOf(text);
  const found = new Set();
  for (let i = 0; i + FIRST_WORDS <= words.length; i += 1) {
    for (const question of questions.get(words.slice(i, i + FIRST_WORDS).join(" ")) ?? []) {
      if (words.slice(i, i + question.split(" ").length).join(" ") === question) found.add(question);
    }
  }
  return found;
}

const report = new Map();
const files = objectsIn(searched, range).filter(([, name]) => !PICTURES.test(name));
for (const [name, text] of readObjects(searched, files)) {
  const found = questionsIn(text);
  const rarities = text.match(/"rarityTier"/g)?.length ?? 0;
  if (found.size === 0 && rarities < 20) continue;
  const entry = report.get(name) ?? { questions: new Set(), rarities: 0, versions: 0 };
  found.forEach((question) => entry.questions.add(question));
  entry.rarities = Math.max(entry.rarities, rarities);
  entry.versions += 1;
  report.set(name, entry);
}
const inMessages = questionsIn(git(searched, ["log", "--format=%B", ...range.split(" ")]).toString());

console.log(`${known} questions known, ${files.length} file versions searched.`);
for (const [name, entry] of [...report].sort((a, b) => b[1].questions.size - a[1].questions.size)) {
  console.log(`  ${name}: ${entry.questions.size} questions, ${entry.rarities} rarities, ${entry.versions} versions`);
  if (process.env.SHOW) for (const question of entry.questions) console.log(`      ${question}`);
}
if (inMessages.size > 0) console.log(`  commit messages: ${inMessages.size} questions`);
if (report.size > 0 || inMessages.size > 0) process.exitCode = 1;
