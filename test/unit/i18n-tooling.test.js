import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build, BuildError, duplicateTopLevelKeys, displayLength, progressOf, directionOf } from '../../scripts/i18n-build.mjs';
import { check, checkMessage, requiredCategories, summaryTable } from '../../scripts/i18n-check.mjs';
import { parseMessage, formatMessage } from '../../web/js/core/i18n.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD_CLI = path.join(REPO, 'scripts/i18n-build.mjs');
const CHECK_CLI = path.join(REPO, 'scripts/i18n-check.mjs');

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------
const temporaryDirs = [];
after(async () => {
  await Promise.all(temporaryDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** A fresh project directory: i18n/source filled from `sources`, nothing built yet. */
async function project(sources) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l10n-i18n-'));
  temporaryDirs.push(root);
  const paths = {
    root,
    sourceDir: path.join(root, 'i18n/source'),
    outDir: path.join(root, 'web/locales'),
    catalogFile: path.join(root, 'i18n/catalog.json'),
  };
  await fs.mkdir(paths.sourceDir, { recursive: true });
  for (const [file, content] of Object.entries(sources)) {
    await fs.writeFile(path.join(paths.sourceDir, file), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return paths;
}

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const writeLocale = (paths, tag, messages) => fs.writeFile(path.join(paths.outDir, `${tag}.json`), typeof messages === 'string' ? messages : JSON.stringify(messages, null, 2));
const exists = (file) => fs.access(file).then(() => true, () => false);

/** Run a CLI and capture its exit code and output. */
function run(script, args, options = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { encoding: 'utf8', ...options }, (error, stdout, stderr) => {
      resolve({ code: error ? /** @type {any} */ (error).code : 0, stdout, stderr });
    });
  });
}

const APP_SOURCE = {
  title: { message: 'Welcome back', description: 'Heading on the start screen.' },
  brand: { message: 'l10n', description: 'Product name.', notranslate: true },
  greeting: { message: 'Hello, {name}!', description: 'Greets the user by name.' },
  files: { message: '{count, plural, one {# file} other {# files}}', description: 'Number of files.' },
  place: { message: '{n, selectordinal, one {#st place} two {#nd place} few {#rd place} other {#th place}}', description: 'Ranking.' },
  owner: { message: '{gender, select, female {her room} male {his room} other {their room}}', description: 'Whose room it is.' },
  progress: { message: '{done, number, percent} complete', description: 'Progress of a download.' },
  short: { message: 'Save', description: 'Button; the button is narrow.', maxLength: 8 },
  long: { message: 'Start a new conversation', description: 'Primary action.' },
  spaced: { message: 'Loading… ', description: 'Prefix; the trailing space matters.' },
  ok: { message: 'OK', description: 'Button.' },
  symbols: { message: '→ {n}', description: 'Arrow and a number.' },
  api: { message: 'Gemini API', description: 'Name of the service.' },
};

/** Correct translations of APP_SOURCE: these must produce no errors and no warnings. */
const GOOD = {
  hi: {
    'app.title': 'वापसी पर स्वागत है',
    'app.brand': 'l10n',
    'app.greeting': 'नमस्ते, {name}!',
    'app.files': '{count, plural, one {# फ़ाइल} other {# फ़ाइलें}}',
    'app.place': '{n, selectordinal, one {#ला स्थान} two {#रा स्थान} few {#था स्थान} many {#ठा स्थान} other {#वाँ स्थान}}',
    'app.owner': '{gender, select, female {उसका कमरा} male {उसका कमरा} other {उनका कमरा}}',
    'app.progress': '{done, number, percent} पूरा',
    'app.short': 'सुरक्षित करें',
    'app.long': 'नई बातचीत शुरू करें',
    'app.spaced': 'लोड हो रहा है… ',
    'app.ok': 'ठीक',
    'app.symbols': '→ {n}',
    'app.api': 'Gemini API',
  },
  ar: {
    'app.title': 'مرحبًا بعودتك',
    'app.brand': 'l10n',
    'app.greeting': 'مرحبًا يا \u2068{name}\u2069!',
    'app.files': '{count, plural, zero {لا ملفات} one {ملف واحد} two {ملفان} few {# ملفات} many {# ملفًا} other {# ملف}}',
    'app.place': '{n, selectordinal, other {المركز #}}',
    'app.owner': '{gender, select, female {غرفتها} male {غرفته} other {غرفتهم}}',
    'app.progress': 'اكتمل {done, number, percent}',
    'app.short': 'حفظ',
    'app.long': 'ابدأ محادثة جديدة',
    'app.spaced': 'جارٍ التحميل… ',
    'app.ok': 'موافق',
    'app.symbols': '→ {n}',
    'app.api': 'واجهة Gemini API',
  },
  ja: {
    'app.title': 'おかえりなさい',
    'app.brand': 'l10n',
    'app.greeting': 'こんにちは、{name}さん!',
    'app.files': '{count, plural, other {#個のファイル}}',
    'app.place': '{n, selectordinal, other {第#位}}',
    'app.owner': '{gender, select, female {彼女の部屋} male {彼の部屋} other {その人の部屋}}',
    'app.progress': '{done, number, percent}完了',
    'app.short': '保存',
    'app.long': '新しい会話を始める',
    'app.spaced': '読み込み中… ',
    'app.ok': 'OK',
    'app.symbols': '→ {n}',
    'app.api': 'Gemini API',
  },
  ru: {
    'app.title': 'С возвращением',
    'app.brand': 'l10n',
    'app.greeting': 'Здравствуйте, {name}!',
    'app.files': '{count, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}',
    'app.place': '{n, selectordinal, other {#-е место}}',
    'app.owner': '{gender, select, female {её комната} male {его комната} other {их комната}}',
    'app.progress': 'Готово: {done, number, percent}',
    'app.short': 'Сохр.',
    'app.long': 'Начать новый разговор',
    'app.spaced': 'Загрузка… ',
    'app.ok': 'ОК',
    'app.symbols': '→ {n}',
    'app.api': 'Gemini API',
  },
};

/** A built project with the given locale files. */
async function builtProject(locales = {}) {
  const paths = await project({ 'app.json': APP_SOURCE });
  await fs.mkdir(paths.outDir, { recursive: true });
  for (const [tag, messages] of Object.entries(locales)) await writeLocale(paths, tag, messages);
  await build(paths);
  return paths;
}

/**
 * Check one locale that is correct except for `changes`; returns its findings as "key:code" (missing keys left out).
 * @param {string} tag @param {Record<string, unknown>} changes  runtime key → translation (undefined removes the key)
 */
async function findings(tag, changes) {
  const base = GOOD[new Intl.Locale(tag).language] || {};
  const messages = { ...base, ...changes };
  for (const key of Object.keys(messages)) if (messages[key] === undefined) delete messages[key];
  const paths = await builtProject({ [tag]: messages });
  const result = await check({ localesDir: paths.outDir, catalogFile: paths.catalogFile, locale: tag });
  const list = (issues) => issues.filter((issue) => issue.code !== 'missing-key').map((issue) => `${issue.key}:${issue.code}`).sort();
  return { errors: list(result.errors), warnings: list(result.warnings), result };
}

// ---------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------
describe('i18n-build', () => {
  test('writes a flat, sorted English catalogue with runtime keys "<namespace>.<key>"', async () => {
    const paths = await project({
      'zeta.json': { last: 'Last', 'a.dotted.key': { message: 'Dotted', description: 'Keys may contain dots.' } },
      'alpha.json': { title: { message: 'Hello, {name}!', description: 'Greeting.' }, shorthand: 'Bare string' },
      'notes.txt': 'not a source file',
    });
    const result = await build(paths);
    const text = await fs.readFile(path.join(paths.outDir, 'en.json'), 'utf8');
    assert.equal(text, `${JSON.stringify({
      'alpha.shorthand': 'Bare string',
      'alpha.title': 'Hello, {name}!',
      'zeta.a.dotted.key': 'Dotted',
      'zeta.last': 'Last',
    }, null, 2)}\n`, 'sorted keys, two-space indent, trailing newline');
    assert.equal(result.messages, 4);
  });

  test('keeps non-Latin and right-to-left source text byte-exact', async () => {
    const paths = await project({ 'demo.json': { hi: 'नमस्ते, {name}!', ar: 'مرحبًا \u2068{name}\u2069', emoji: '👩‍👩‍👧 {n}' } });
    await build(paths);
    assert.deepEqual(await readJson(path.join(paths.outDir, 'en.json')), { 'demo.ar': 'مرحبًا \u2068{name}\u2069', 'demo.emoji': '👩‍👩‍👧 {n}', 'demo.hi': 'नमस्ते, {name}!' });
  });

  test('writes the translators\' catalogue with arguments, plural flag and constraints', async () => {
    const paths = await builtProject();
    const catalog = await readJson(paths.catalogFile);
    assert.deepEqual(Object.keys(catalog), Object.keys(catalog).slice().sort(), 'sorted');
    assert.deepEqual(catalog['app.greeting'], { message: 'Hello, {name}!', description: 'Greets the user by name.', args: ['name'], plural: false });
    assert.deepEqual(catalog['app.files'], { message: APP_SOURCE.files.message, description: 'Number of files.', args: ['count'], plural: true });
    assert.equal(catalog['app.place'].plural, true, 'selectordinal counts as plural');
    assert.equal(catalog['app.owner'].plural, false);
    assert.deepEqual(catalog['app.owner'].args, ['gender']);
    assert.equal(catalog['app.short'].maxLength, 8);
    assert.equal(catalog['app.brand'].notranslate, true);
    assert.equal('maxLength' in catalog['app.title'], false);
    assert.equal('notranslate' in catalog['app.title'], false);
  });

  test('catalogue arguments cover nested blocks and never include "#"', async () => {
    const paths = await project({
      'x.json': {
        nested: '{who} {g, select, female {sent {n, plural, one {# file to {to}} other {# files to {to}}}} other {sent {n, plural, one {# file} other {# files}}}}',
        bare: 'Nothing here',
      },
    });
    await build(paths);
    const catalog = await readJson(paths.catalogFile);
    assert.deepEqual(catalog['x.nested'].args, ['g', 'n', 'to', 'who']);
    assert.equal(catalog['x.nested'].plural, true, 'a plural nested in a select is found');
    assert.deepEqual(catalog['x.nested'].description, '');
    assert.deepEqual(catalog['x.bare'], { message: 'Nothing here', description: '', args: [], plural: false });
  });

  test('indexes every locale file: autonym, English name, progress, direction; English first, then by English name', async () => {
    const keys = Object.keys(GOOD.hi);
    const paths = await builtProject({
      hi: GOOD.hi,
      ar: Object.fromEntries(Object.entries(GOOD.ar).slice(0, 4)),
      ja: { 'app.title': GOOD.ja['app.title'], 'app.removed': 'ゴミ' },
      es: {},
      fr: { 'app.title': 'Bon retour' },
      'pa-Arab': { 'app.title': 'جی آیاں نوں' },
      he: { 'app.title': 'ברוך שובך' },
    });
    const index = await readJson(path.join(paths.outDir, 'index.json'));
    assert.deepEqual(index.map((entry) => entry.tag), ['en', 'ar', 'fr', 'he', 'hi', 'ja', 'pa-Arab', 'es']);
    const byTag = Object.fromEntries(index.map((entry) => [entry.tag, entry]));
    assert.deepEqual(byTag.en, { tag: 'en', name: 'English', english: 'English', progress: 1, dir: 'ltr' });
    assert.deepEqual(byTag.hi, { tag: 'hi', name: 'हिन्दी', english: 'Hindi', progress: 1, dir: 'ltr' });
    assert.deepEqual(byTag.ar, { tag: 'ar', name: 'العربية', english: 'Arabic', progress: Math.round((4 / keys.length) * 100) / 100, dir: 'rtl' });
    assert.deepEqual(byTag.ja, { tag: 'ja', name: '日本語', english: 'Japanese', progress: Math.round((1 / keys.length) * 100) / 100, dir: 'ltr' });
    assert.deepEqual(byTag.es, { tag: 'es', name: 'Español', english: 'Spanish', progress: 0, dir: 'ltr' });
    assert.equal(byTag.fr.name, 'Français', 'the autonym is capitalised');
    assert.equal(byTag.he.dir, 'rtl');
    assert.equal(byTag['pa-Arab'].dir, 'rtl', 'direction follows the script, not just the language');
    for (const entry of index) {
      assert.equal(entry.name, entry.name.normalize('NFC'));
      assert.ok(entry.progress >= 0 && entry.progress <= 1);
      assert.equal(entry.english, new Intl.DisplayNames(['en'], { type: 'language' }).of(entry.tag));
    }
  });

  test('ignores files that are not locale catalogues', async () => {
    const paths = await builtProject({ hi: GOOD.hi, en_US: { 'app.title': 'Howdy' }, 'EN-gb': {}, ko: '[1, 2, 3]', th: '{ broken' });
    const result = await build(paths);
    assert.deepEqual(result.locales.map((entry) => entry.tag), ['en', 'hi']);
    assert.deepEqual(result.skipped.sort(), ['EN-gb.json', 'en_US.json', 'ko.json', 'th.json']);
    const index = await readJson(path.join(paths.outDir, 'index.json'));
    assert.deepEqual(index.map((entry) => entry.tag), ['en', 'hi'], 'index.json does not list itself either');
  });

  test('progress is the share of catalogue keys present; only a complete locale reports 1', () => {
    const keys = Array.from({ length: 200 }, (_, i) => `k.${i}`);
    const having = (n) => Object.fromEntries(keys.slice(0, n).map((key) => [key, 'x']));
    assert.equal(progressOf(having(200), keys), 1);
    assert.equal(progressOf(having(199), keys), 0.99);
    assert.equal(progressOf(having(150), keys), 0.75);
    assert.equal(progressOf(having(67), keys), 0.34);
    assert.equal(progressOf(having(1), keys), 0.01);
    assert.equal(progressOf({}, keys), 0);
    assert.equal(progressOf({ 'other.key': 'x', toString: 'x' }, keys), 0, 'unknown keys do not count');
    assert.equal(progressOf({}, []), 1);
  });

  test('direction of a locale follows its script', () => {
    for (const tag of ['ar', 'he', 'fa', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb', 'ks', 'pa-Arab', 'az-Arab']) assert.equal(directionOf(tag), 'rtl', tag);
    for (const tag of ['en', 'hi', 'ja', 'zh-Hant', 'ru', 'pa', 'sd-Deva', 'az', 'th', 'ta']) assert.equal(directionOf(tag), 'ltr', tag);
  });

  test('is idempotent: a second run changes nothing on disk', async () => {
    const paths = await builtProject({ hi: GOOD.hi, ar: GOOD.ar });
    const files = [path.join(paths.outDir, 'en.json'), path.join(paths.outDir, 'index.json'), paths.catalogFile];
    const snapshot = async () => Promise.all(files.map(async (file) => [await fs.readFile(file, 'utf8'), (await fs.stat(file)).mtimeMs]));
    const before = await snapshot();
    const again = await build(paths);
    assert.deepEqual(again.written, []);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await fs.readdir(paths.outDir)).sort(), ['ar.json', 'en.json', 'hi.json', 'index.json', 'meta'], 'no temporary files left behind');
    assert.deepEqual(await fs.readdir(path.join(paths.outDir, 'meta')), ['source.json']);
  });

  test('writes what the app needs to translate itself: notes for a language model and the names to keep', async () => {
    const paths = await project({ 'a.json': {
      live: { message: 'Live', description: 'Label of the real-time mode.' },
      brand: { message: 'l10n', description: 'Product name.', notranslate: true },
      bare: 'No description here',
    } });
    const result = await build(paths);
    const metaFile = path.join(paths.outDir, 'meta', 'source.json');
    assert.ok(result.written.includes(metaFile));
    assert.deepEqual(await readJson(metaFile), {
      notes: { 'a.brand': 'Product name.', 'a.live': 'Label of the real-time mode.' },
      keep: ['a.brand'],
    });
    const index = await readJson(path.join(paths.outDir, 'index.json'));
    assert.deepEqual(index.map((entry) => entry.tag), ['en'], 'the meta folder is not taken for a locale');
  });

  test('rebuilds after a source change and reports what it wrote', async () => {
    const paths = await builtProject({ hi: GOOD.hi });
    await fs.writeFile(path.join(paths.sourceDir, 'extra.json'), JSON.stringify({ added: 'New message' }));
    const result = await build(paths);
    assert.deepEqual(result.written.map((file) => path.basename(file)).sort(), ['catalog.json', 'en.json', 'index.json']);
    assert.equal((await readJson(path.join(paths.outDir, 'en.json')))['extra.added'], 'New message');
    const hindi = (await readJson(path.join(paths.outDir, 'index.json'))).find((entry) => entry.tag === 'hi');
    assert.ok(hindi.progress < 1, 'Hindi is no longer complete');
  });

  test('creates the output directories', async () => {
    const paths = await project({ 'a.json': { b: 'B' } });
    paths.outDir = path.join(paths.root, 'deep/er/locales');
    paths.catalogFile = path.join(paths.root, 'other/place/catalog.json');
    await build(paths);
    assert.deepEqual(await readJson(path.join(paths.outDir, 'en.json')), { 'a.b': 'B' });
    assert.deepEqual(Object.keys(await readJson(paths.catalogFile)), ['a.b']);
    assert.deepEqual((await readJson(path.join(paths.outDir, 'index.json'))).map((entry) => entry.tag), ['en']);
  });

  describe('invalid sources', () => {
    /** @returns {Promise<{problems: Array<{file: string, key?: string, message: string}>, paths: any}>} */
    async function failing(sources) {
      const paths = await project(sources);
      let caught;
      try { await build(paths); } catch (err) { caught = err; }
      assert.ok(caught instanceof BuildError, 'build() throws a BuildError');
      assert.equal(await exists(path.join(paths.outDir, 'en.json')), false, 'nothing is written');
      assert.equal(await exists(paths.catalogFile), false, 'nothing is written');
      return { problems: caught.problems, paths };
    }

    test('an ICU syntax error names the file and the key', async () => {
      const { problems } = await failing({ 'ok.json': { fine: 'Fine' }, 'bad.json': { good: 'Good', broken: { message: 'Hello, {name!', description: '' } } });
      assert.equal(problems.length, 1);
      assert.equal(problems[0].file, 'bad.json');
      assert.equal(problems[0].key, 'broken');
      assert.match(problems[0].message, /ICU message/);
    });

    test('a plural without "other" is rejected', async () => {
      const { problems } = await failing({ 'a.json': { n: '{n, plural, one {# thing}}' } });
      assert.match(problems[0].message, /"other"/);
    });

    test('two files producing the same runtime key', async () => {
      const { problems } = await failing({ 'a.json': { 'b.c': 'From a.json' }, 'a.b.json': { c: 'From a.b.json' } });
      assert.equal(problems.length, 1);
      assert.match(problems[0].message, /duplicate runtime key "a\.b\.c"/);
      assert.ok(problems[0].message.includes('a.b.json') || problems[0].file === 'a.b.json');
    });

    test('the same key twice in one file', async () => {
      const { problems } = await failing({ 'a.json': '{ "save": "Save", "open": "Open", "save": "Keep" }' });
      assert.deepEqual(problems.map((problem) => [problem.file, problem.key]), [['a.json', 'save']]);
      assert.match(problems[0].message, /more than once/);
    });

    test('malformed JSON, wrong shapes and wrong field types', async () => {
      const { problems } = await failing({
        'json.json': '{ "a": ',
        'list.json': '["a"]',
        'fields.json': {
          number: 5,
          noMessage: { description: 'no message' },
          typo: { message: 'x', desciption: 'typo in the field name' },
          limit: { message: 'x', maxLength: '8' },
          zero: { message: 'x', maxLength: 0 },
          flag: { message: 'x', notranslate: 'yes' },
          note: { message: 'x', description: 5 },
        },
      });
      const found = problems.map((problem) => `${problem.file}:${problem.key ?? ''}`).sort();
      assert.deepEqual(found, ['fields.json:flag', 'fields.json:limit', 'fields.json:noMessage', 'fields.json:note', 'fields.json:number', 'fields.json:typo', 'fields.json:zero', 'json.json:', 'list.json:']);
      assert.match(problems.find((problem) => problem.key === 'typo').message, /unknown field "desciption"/);
      assert.match(problems.find((problem) => problem.file === 'json.json').message, /invalid JSON/);
    });

    test('an English message longer than its own maxLength', async () => {
      const { problems } = await failing({ 'a.json': { wide: { message: 'Far too long for a button', description: '', maxLength: 10 } } });
      assert.equal(problems[0].key, 'wide');
      assert.match(problems[0].message, /maxLength/);
    });

    test('every problem is reported, not just the first', async () => {
      const { problems } = await failing({ 'a.json': { one: '{', two: '{x, plural, one {y}}' }, 'b.json': { three: '}' } });
      assert.deepEqual(problems.map((problem) => `${problem.file}:${problem.key}`), ['a.json:one', 'a.json:two', 'b.json:three']);
    });

    test('a failed build leaves the previous output untouched', async () => {
      const paths = await builtProject();
      const before = await fs.readFile(path.join(paths.outDir, 'en.json'), 'utf8');
      await fs.writeFile(path.join(paths.sourceDir, 'app.json'), '{ "title": "Half-edited {');
      await assert.rejects(build(paths), BuildError);
      assert.equal(await fs.readFile(path.join(paths.outDir, 'en.json'), 'utf8'), before);
    });
  });

  test('duplicateTopLevelKeys only looks at the top level and understands escapes', () => {
    assert.deepEqual(duplicateTopLevelKeys('{"a": 1, "b": {"a": 2, "a": 3}, "c": ["a", "a"]}'), []);
    assert.deepEqual(duplicateTopLevelKeys('{"a": "x", "b": "\\"a\\": {", "a": "y", "b": 1}').sort(), ['a', 'b']);
    assert.deepEqual(duplicateTopLevelKeys('{"k\\u0065y": 1, "key": 2}'), ['key'], 'escaped and plain spellings are the same key');
    assert.deepEqual(duplicateTopLevelKeys('{"नाम": 1, "نام": 2, "नाम": 3}'), ['नाम']);
    assert.deepEqual(duplicateTopLevelKeys('{"a": "a", "b": "a"}'), [], 'values are not keys');
  });

  test('displayLength counts user-perceived characters of the longest variant, placeholders excluded', () => {
    const length = (source, locale) => displayLength(parseMessage(source), locale);
    assert.equal(length('Save'), 4);
    assert.equal(length('Hello, {name}!'), 8);
    assert.equal(length('{n, plural, one {# file} other {# files}}'), 6);
    assert.equal(length('{g, select, a {short} other {much longer}} tail'), 16);
    assert.equal(length('👩‍👩‍👧 family'), 8, 'an emoji family is one character');
    assert.equal(length('é'.normalize('NFD')), 1, 'a letter with a combining accent is one character');
    assert.ok(length('सुरक्षित करें', 'hi') <= 8, 'Devanagari syllables are not counted per code unit');
    assert.equal(length(''), 0);
  });

  describe('command line', () => {
    test('builds with explicit paths and is quiet about unchanged files the second time', async () => {
      const paths = await project({ 'app.json': APP_SOURCE });
      const args = ['--source', paths.sourceDir, '--out', paths.outDir, '--catalog', paths.catalogFile];
      const first = await run(BUILD_CLI, args);
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stdout, /13 messages/);
      assert.deepEqual(Object.keys(await readJson(path.join(paths.outDir, 'en.json'))).length, 13);
      const second = await run(BUILD_CLI, args);
      assert.equal(second.code, 0);
      assert.match(second.stdout, /up to date/);
    });

    test('relative paths are resolved against the working directory; --flag=value works', async () => {
      const paths = await project({ 'a.json': { b: 'B' } });
      const result = await run(BUILD_CLI, ['--source=i18n/source', '--out=web/locales', '--catalog=i18n/catalog.json'], { cwd: paths.root });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await readJson(path.join(paths.outDir, 'en.json')), { 'a.b': 'B' });
    });

    test('exits 0 with a notice when there are no sources yet', async () => {
      const paths = await project({});
      await fs.rm(paths.sourceDir, { recursive: true });
      const result = await run(BUILD_CLI, ['--source', paths.sourceDir, '--out', paths.outDir, '--catalog', paths.catalogFile]);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /nothing to build/);
      assert.equal(await exists(paths.outDir), false);
    });

    test('exits 1 and names file and key when a source is invalid', async () => {
      const paths = await project({ 'bad.json': { broken: 'Hello, {name!' } });
      const result = await run(BUILD_CLI, ['--source', paths.sourceDir, '--out', paths.outDir, '--catalog', paths.catalogFile]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /bad\.json: "broken": ICU message/);
      assert.equal(await exists(path.join(paths.outDir, 'en.json')), false);
    });

    test('exits 2 on an unknown option', async () => {
      const result = await run(BUILD_CLI, ['--nope']);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /unknown option --nope/);
      assert.match(result.stderr, /usage:/);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------------------------
describe('i18n-check', () => {
  for (const tag of Object.keys(GOOD)) {
    test(`a correct ${tag} translation has no errors and no warnings`, async () => {
      const { result } = await findings(tag, {});
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(result.locales, [{ locale: tag, total: 13, translated: 13, missing: 0, errors: 0, warnings: 0 }]);
    });
  }

  test('the fixtures really format in their own language', () => {
    assert.equal(formatMessage(GOOD.ar['app.files'], { count: 2 }, 'ar'), 'ملفان');
    assert.equal(formatMessage(GOOD.ru['app.files'], { count: 3 }, 'ru'), '3 файла');
    assert.equal(formatMessage(GOOD.hi['app.place'], { n: 2 }, 'hi-u-nu-latn'), '2रा स्थान');
  });

  test('the built English catalogue checks clean, including against itself', async () => {
    const paths = await builtProject();
    const result = await check({ localesDir: paths.outDir, catalogFile: paths.catalogFile });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.locales, [{ locale: 'en', total: 13, translated: 13, missing: 0, errors: 0, warnings: 0 }]);
  });

  describe('errors', () => {
    test('unknown-key: a key that is not in the catalogue', async () => {
      const { errors, result } = await findings('hi', { 'app.gone': 'हटाया गया', 'ap.title': 'वर्तनी की ग़लती' });
      assert.deepEqual(errors, ['ap.title:unknown-key', 'app.gone:unknown-key']);
      assert.equal(result.locales[0].translated, 13, 'unknown keys are not counted as translated');
    });

    test('stale-source: en.json no longer matches the sources', async () => {
      const paths = await builtProject();
      const english = await readJson(path.join(paths.outDir, 'en.json'));
      await writeLocale(paths, 'en', { ...english, 'app.title': 'Welcome back!' });
      const result = await check({ localesDir: paths.outDir, catalogFile: paths.catalogFile });
      assert.deepEqual(result.errors.map((issue) => `${issue.locale}:${issue.key}:${issue.code}`), ['en:app.title:stale-source']);
    });

    test('icu-syntax: a translation that does not parse', async () => {
      const { errors, result } = await findings('hi', { 'app.greeting': 'नमस्ते, {name!', 'app.files': '{count, plural, one {# फ़ाइल}}' });
      assert.deepEqual(errors, ['app.files:icu-syntax', 'app.greeting:icu-syntax']);
      assert.match(result.errors.find((issue) => issue.key === 'app.files').message, /"other"/, '"other" is always required');
    });

    test('args-mismatch: translated, renamed, dropped or invented placeholders', async () => {
      const translated = await findings('hi', { 'app.greeting': 'नमस्ते, {नाम}!' });
      assert.deepEqual(translated.errors, ['app.greeting:args-mismatch']);
      const message = translated.result.errors[0].message;
      assert.ok(message.includes('{name}') && message.includes('{नाम}'), message);

      assert.deepEqual((await findings('hi', { 'app.greeting': 'नमस्ते!' })).errors, ['app.greeting:args-mismatch']);
      assert.deepEqual((await findings('hi', { 'app.greeting': 'नमस्ते, {name} {surname}!' })).errors, ['app.greeting:args-mismatch']);
      assert.deepEqual((await findings('hi', { 'app.greeting': 'नमस्ते, {Name}!' })).errors, ['app.greeting:args-mismatch'], 'names are case-sensitive');
      assert.deepEqual((await findings('ar', { 'app.greeting': 'مرحبًا يا {الاسم}!' })).errors, ['app.greeting:args-mismatch']);
      assert.deepEqual((await findings('hi', { 'app.greeting': "नमस्ते, '{name}'!" })).errors, ['app.greeting:args-mismatch'], 'a quoted placeholder is text, not a placeholder');
    });

    test('"#" is not an argument: it may be dropped or replaced by the argument itself', async () => {
      const spelledOut = await findings('hi', { 'app.files': '{count, plural, one {एक फ़ाइल} other {{count} फ़ाइलें}}' });
      assert.deepEqual(spelledOut.errors, []);
      const noPlural = await findings('ja', { 'app.files': '{count}個のファイル' });
      assert.deepEqual(noPlural.errors, [], 'a language without plural forms may drop the plural block');
    });

    test('format-mismatch: a number/date/time format was dropped or changed', async () => {
      assert.deepEqual((await findings('hi', { 'app.progress': '{done} पूरा' })).errors, ['app.progress:format-mismatch']);
      assert.deepEqual((await findings('hi', { 'app.progress': '{done, number} पूरा' })).errors, ['app.progress:format-mismatch']);
      assert.deepEqual((await findings('hi', { 'app.greeting': 'नमस्ते, {name, date}!' })).errors, ['app.greeting:format-mismatch']);
    });

    test('plural-missing-category: every category the language can select is required', async () => {
      const arabic = await findings('ar', { 'app.files': '{count, plural, one {ملف واحد} other {# ملف}}' });
      assert.deepEqual(arabic.errors, ['app.files:plural-missing-category']);
      for (const category of ['zero', 'two', 'few', 'many']) assert.ok(arabic.result.errors[0].message.includes(category), category);

      const russian = await findings('ru', { 'app.files': '{count, plural, one {# файл} other {# файла}}' });
      assert.deepEqual(russian.errors, ['app.files:plural-missing-category']);
      assert.match(russian.result.errors[0].message, /lacks few, many/);
    });

    test('plural-missing-category: exact "=n" branches never replace a category', async () => {
      const { errors, result } = await findings('ru', { 'app.files': '{count, plural, =1 {один файл} few {# файла} many {# файлов} other {# файла}}' });
      assert.deepEqual(errors, ['app.files:plural-missing-category']);
      assert.match(result.errors[0].message, /lacks one\b/);
      const withBoth = await findings('ru', { 'app.files': '{count, plural, =0 {нет файлов} one {# файл} few {# файла} many {# файлов} other {# файла}}' });
      assert.deepEqual(withBoth.errors, [], 'extra exact branches are welcome');
    });

    test('plural-missing-category: selectordinal is checked against ordinal rules, nested blocks too', async () => {
      const hindi = await findings('hi', { 'app.place': '{n, selectordinal, one {#ला स्थान} other {#वाँ स्थान}}' });
      assert.deepEqual(hindi.errors, ['app.place:plural-missing-category']);
      assert.match(hindi.result.errors[0].message, /selectordinal/);
      assert.deepEqual(requiredCategories('hi', 'ordinal').slice().sort(), ['few', 'many', 'one', 'other', 'two']);
      assert.deepEqual(requiredCategories('ja', 'cardinal'), ['other']);

      const british = await findings('en-GB', { 'app.place': '{n, selectordinal, one {#st place} two {#nd place} other {#th place}}' });
      assert.deepEqual(british.errors, ['app.place:plural-missing-category']);

      const nested = await findings('ar', { 'app.owner': '{gender, select, female {غرفتها} male {غرفته} other {{gender, plural, one {غرفة} other {غرف}}}}' });
      assert.ok(nested.errors.includes('app.owner:plural-missing-category'), 'a plural nested in a select is checked');
    });

    test('a category the language never selects is harmless', async () => {
      const { errors } = await findings('ja', { 'app.files': '{count, plural, one {#個のファイル} other {#個のファイル}}' });
      assert.deepEqual(errors, []);
    });

    test('plural-invalid-selector: a misspelt category', async () => {
      const { errors, result } = await findings('hi', { 'app.files': '{count, plural, one {# फ़ाइल} others {# फ़ाइलें} other {# फ़ाइलें}}' });
      assert.deepEqual(errors, ['app.files:plural-invalid-selector']);
      assert.match(result.errors[0].message, /others/);
    });

    test('select-mismatch: options must stay exactly the English ones', async () => {
      const cases = {
        translatedKeys: '{gender, select, महिला {उसका कमरा} पुरुष {उसका कमरा} other {उनका कमरा}}',
        dropped: '{gender, select, female {उसका कमरा} other {उनका कमरा}}',
        added: '{gender, select, female {उसका कमरा} male {उसका कमरा} neutral {उनका कमरा} other {उनका कमरा}}',
        flattened: '{gender} का कमरा',
      };
      for (const [name, translation] of Object.entries(cases)) {
        assert.deepEqual((await findings('hi', { 'app.owner': translation })).errors, ['app.owner:select-mismatch'], name);
      }
      const invented = await findings('hi', { 'app.greeting': '{name, select, other {नमस्ते, {name}!}}' });
      assert.deepEqual(invented.errors, ['app.greeting:select-mismatch'], 'a select English does not have');
    });

    test('too-long: over the maxLength of the source, measured in user-perceived characters', async () => {
      const { errors, result } = await findings('fr', { 'app.short': 'Enregistrer' });
      assert.deepEqual(errors, ['app.short:too-long']);
      assert.match(result.errors[0].message, /11 characters, the limit is 8/);
      assert.ok('सुरक्षित करें'.length > 8, 'more than 8 UTF-16 units…');
      assert.deepEqual((await findings('hi', { 'app.short': 'सुरक्षित करें' })).errors, [], '…but not more than 8 characters');
    });

    test('html: markup in a message', async () => {
      for (const translation of ['<b>नमस्ते</b>, {name}!', 'नमस्ते,<br>{name}!', '<a href="https://example.com/{name}">नमस्ते</a>', 'नमस्ते <!-- {name} -->', '<SCRIPT>alert(1)</SCRIPT>{name}']) {
        assert.deepEqual((await findings('hi', { 'app.greeting': translation })).errors, ['app.greeting:html'], translation);
      }
      for (const translation of ['नमस्ते, {name} < 3 > 2!', 'नमस्ते, <{name}>!', '«नमस्ते», {name}!']) {
        assert.deepEqual((await findings('hi', { 'app.greeting': translation })).errors, [], translation);
      }
    });

    test('bidi-unbalanced: direction controls must pair up', async () => {
      const broken = {
        unclosedEmbedding: '\u202Bمرحبًا يا {name}!',
        unclosedOverride: 'مرحبًا يا \u202E{name}!',
        unclosedIsolate: 'مرحبًا يا \u2067{name}!',
        strayPop: 'مرحبًا يا {name}\u202C!',
        strayPopIsolate: 'مرحبًا يا {name}\u2069!',
        crossed: 'مرحبًا \u2066\u202B{name}\u2069\u202C!',
      };
      for (const [name, translation] of Object.entries(broken)) {
        assert.deepEqual((await findings('ar', { 'app.greeting': translation })).errors, ['app.greeting:bidi-unbalanced'], name);
      }
      const fine = ['مرحبًا يا \u2068{name}\u2069!', '\u202Bمرحبًا \u2066{name}\u2069\u202C!', 'مرحبًا\u200F يا {name}\u200E!'];
      for (const translation of fine) assert.deepEqual((await findings('ar', { 'app.greeting': translation })).errors, [], JSON.stringify(translation));
    });

    test('replacement-char: text damaged by an encoding error', async () => {
      assert.deepEqual((await findings('hi', { 'app.title': 'वापसी पर स्व\uFFFDगत है' })).errors, ['app.title:replacement-char']);
    });

    test('invalid-value: a translation that is not a string', async () => {
      const { errors } = await findings('hi', { 'app.title': { message: 'वापसी' }, 'app.ok': 5, 'app.short': null });
      assert.deepEqual(errors, ['app.ok:invalid-value', 'app.short:invalid-value', 'app.title:invalid-value']);
    });

    test('invalid-file and invalid-locale: files that cannot be checked at all', async () => {
      const paths = await builtProject({ hi: '{ "app.title": ', ja: '["app.title"]', en_US: {}, 'EN-gb': {} });
      const result = await check({ localesDir: paths.outDir, catalogFile: paths.catalogFile });
      assert.deepEqual(result.errors.map((issue) => `${issue.locale}:${issue.code}`).sort(), ['EN-gb:invalid-locale', 'en_US:invalid-locale', 'hi:invalid-file', 'ja:invalid-file']);
      assert.match(result.errors.find((issue) => issue.locale === 'EN-gb').message, /en-GB/, 'suggests the canonical spelling');
      assert.ok(result.errors.every((issue) => issue.key === ''));
      assert.deepEqual(result.warnings, [], 'no pile of missing-key warnings for an unreadable file');
    });

    test('one message can have several problems; each is reported', async () => {
      const { errors } = await findings('hi', { 'app.greeting': '<b>नमस्ते\uFFFD</b>, {नाम}!\u202E' });
      assert.deepEqual(errors, ['app.greeting:args-mismatch', 'app.greeting:bidi-unbalanced', 'app.greeting:html', 'app.greeting:replacement-char']);
    });
  });

  describe('warnings', () => {
    test('missing-key: counted per locale, not an error', async () => {
      const { result } = await findings('hi', { 'app.title': undefined, 'app.long': undefined });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.warnings.map((issue) => `${issue.key}:${issue.code}`), ['app.long:missing-key', 'app.title:missing-key']);
      assert.deepEqual(result.locales, [{ locale: 'hi', total: 13, translated: 11, missing: 2, errors: 0, warnings: 2 }]);
    });

    test('whitespace: leading or trailing whitespace differs from English', async () => {
      assert.deepEqual((await findings('hi', { 'app.spaced': 'लोड हो रहा है…' })).warnings, ['app.spaced:whitespace'], 'lost the trailing space');
      assert.deepEqual((await findings('hi', { 'app.title': ' वापसी पर स्वागत है' })).warnings, ['app.title:whitespace'], 'gained a leading space');
      assert.deepEqual((await findings('hi', { 'app.title': 'वापसी पर स्वागत है\n' })).warnings, ['app.title:whitespace'], 'gained a trailing newline');
      assert.deepEqual((await findings('hi', { 'app.spaced': 'लोड हो रहा है…\u00A0' })).warnings, ['app.spaced:whitespace'], 'a different kind of space');
    });

    test('untranslated: identical to English', async () => {
      const french = { 'app.title': 'Welcome back', 'app.greeting': 'Hello, {name}!', 'app.files': APP_SOURCE.files.message };
      const { warnings, errors } = await findings('fr', french);
      assert.deepEqual(warnings, ['app.files:untranslated', 'app.greeting:untranslated', 'app.title:untranslated']);
      assert.deepEqual(errors, ['app.files:plural-missing-category'], 'and French needs a "many" form the English plural lacks');
    });

    test('untranslated: not for brands, short words, symbols, acronyms or regional English', async () => {
      const same = Object.fromEntries(Object.entries(APP_SOURCE).map(([key, entry]) => [`app.${key}`, entry.message]));
      const french = await findings('fr', { 'app.brand': same['app.brand'], 'app.ok': same['app.ok'], 'app.symbols': same['app.symbols'], 'app.api': same['app.api'] });
      assert.deepEqual(french.warnings, []);
      const british = await findings('en-GB', same);
      assert.deepEqual(british.warnings, []);
      assert.deepEqual(british.errors, []);
    });

    test('long: much longer than a non-trivial English message', async () => {
      const long = 'Commencer dès maintenant une toute nouvelle conversation avec quelqu’un';
      assert.ok([...long].length > 2.5 * 'Start a new conversation'.length);
      const { warnings, errors, result } = await findings('fr', { 'app.long': long });
      assert.deepEqual(warnings, ['app.long:long']);
      assert.deepEqual(errors, []);
      assert.match(result.warnings[0].message, /2\.5×/);
      assert.deepEqual((await findings('fr', { 'app.ok': 'D’accord, c’est entendu' })).warnings, [], 'short English words may expand freely');
      assert.deepEqual((await findings('fr', { 'app.long': 'Démarrer une nouvelle conversation' })).warnings, []);
    });

    test('script: a translation without a single character of the expected script', async () => {
      assert.deepEqual((await findings('hi', { 'app.title': 'Vaapsi par swagat hai' })).warnings, ['app.title:script'], 'romanised Hindi');
      assert.deepEqual((await findings('ar', { 'app.title': 'Bienvenue' })).warnings, ['app.title:script']);
      assert.deepEqual((await findings('ja', { 'app.title': 'Okaerinasai' })).warnings, ['app.title:script']);
      assert.deepEqual((await findings('ru', { 'app.title': 'वापसी पर स्वागत है' })).warnings, ['app.title:script'], 'the wrong non-Latin script');
      const english = await findings('hi', { 'app.title': 'Welcome back' });
      assert.deepEqual(english.warnings, ['app.title:script', 'app.title:untranslated']);
    });

    test('script: mixed text, brands, acronyms and letterless messages are fine', async () => {
      assert.deepEqual((await findings('hi', { 'app.title': 'Wi-Fi पर वापसी' })).warnings, [], 'mixed scripts');
      assert.deepEqual((await findings('hi', { 'app.long': 'Google Chrome PWA' })).warnings, [], 'only brands and acronyms');
      assert.deepEqual((await findings('ja', { 'app.title': 'お帰り' })).warnings, [], 'kana and kanji both count as Japanese');
      assert.deepEqual((await findings('ja', { 'app.title': 'オカエリ' })).warnings, []);
      assert.deepEqual((await findings('fr', { 'app.title': 'Bon retour' })).warnings, [], 'Latin-script languages are not checked');
    });

    test('the caller can add brand names to the built-in list', async () => {
      const paths = await builtProject({ hi: { ...GOOD.hi, 'app.title': 'Acme Translator' } });
      const options = { localesDir: paths.outDir, catalogFile: paths.catalogFile, locale: 'hi' };
      assert.deepEqual((await check(options)).warnings.map((issue) => issue.code), ['script']);
      assert.deepEqual((await check({ ...options, brands: ['Acme Translator'] })).warnings, []);
    });
  });

  describe('checkMessage', () => {
    const entry = { message: 'Hello, {name}!', description: '', args: ['name'], plural: false };
    test('returns [code, message] pairs for one translation', () => {
      assert.deepEqual(checkMessage({ locale: 'hi', entry, value: 'नमस्ते, {name}!' }), { errors: [], warnings: [] });
      const { errors, warnings } = checkMessage({ locale: 'hi', entry, value: 'Hello, {name}!' });
      assert.deepEqual(errors, []);
      assert.deepEqual(warnings.map(([code]) => code), ['untranslated', 'script']);
      for (const [, message] of warnings) assert.equal(typeof message, 'string');
    });
    test('a "notranslate" entry may stay as it is in any language', () => {
      const brand = { message: 'Hello World', description: '', args: [], plural: false, notranslate: true };
      assert.deepEqual(checkMessage({ locale: 'hi', entry: brand, value: 'Hello World' }), { errors: [], warnings: [] });
    });
  });

  describe('options', () => {
    test('issues carry locale, key, code and message; they are grouped by locale', async () => {
      const paths = await builtProject({ hi: { ...GOOD.hi, 'app.greeting': 'नमस्ते!' }, ar: { ...GOOD.ar, 'app.nope': 'x' }, ja: GOOD.ja });
      const result = await check({ localesDir: paths.outDir, catalogFile: paths.catalogFile });
      assert.deepEqual(result.errors.map(({ locale, key, code }) => ({ locale, key, code })), [
        { locale: 'ar', key: 'app.nope', code: 'unknown-key' },
        { locale: 'hi', key: 'app.greeting', code: 'args-mismatch' },
      ]);
      for (const issue of result.errors) assert.ok(typeof issue.message === 'string' && issue.message.length > 0);
      assert.deepEqual(result.locales.map((row) => [row.locale, row.errors]), [['ar', 1], ['en', 0], ['hi', 1], ['ja', 0]]);
    });

    test('locale limits the check to one file; an unknown locale is an error', async () => {
      const paths = await builtProject({ hi: { ...GOOD.hi, 'app.greeting': 'नमस्ते!' }, ja: GOOD.ja });
      const result = await check({ localesDir: paths.outDir, catalogFile: paths.catalogFile, locale: 'ja' });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.locales.map((row) => row.locale), ['ja']);
      await assert.rejects(check({ localesDir: paths.outDir, catalogFile: paths.catalogFile, locale: 'sw' }), /no catalogue for locale "sw"/);
    });

    test('without a catalogue file the sources are read directly, when given', async () => {
      const paths = await builtProject({ hi: GOOD.hi });
      await fs.rm(paths.catalogFile);
      const result = await check({ localesDir: paths.outDir, catalogFile: paths.catalogFile, sourceDir: paths.sourceDir });
      assert.deepEqual(result.errors, []);
      assert.equal(result.locales.find((row) => row.locale === 'hi').translated, 13);
      await assert.rejects(check({ localesDir: paths.outDir, catalogFile: paths.catalogFile }), /cannot read the catalogue/);
    });

    test('summaryTable lines up one row per locale', () => {
      const table = summaryTable([
        { locale: 'hi', total: 258, translated: 258, missing: 0, errors: 0, warnings: 2 },
        { locale: 'zh-Hant', total: 258, translated: 257, missing: 1, errors: 12, warnings: 0 },
      ]);
      const lines = table.split('\n');
      assert.equal(lines.length, 4);
      assert.match(lines[0], /^Locale\s+Keys\s+Done\s+Missing\s+Errors\s+Warnings$/);
      assert.match(lines[2], /^hi\s+258\/258\s+100%\s+0\s+0\s+2$/);
      assert.match(lines[3], /^zh-Hant\s+257\/258\s+99%\s+1\s+12\s+0$/, 'an incomplete locale never shows 100%');
      assert.equal(new Set(lines.filter((_, i) => i !== 1).map((line) => line.length)).size, 1, 'columns are aligned');
    });
  });

  describe('command line', () => {
    const args = (paths, ...extra) => ['--locales', paths.outDir, '--catalog', paths.catalogFile, '--source', paths.sourceDir, ...extra];

    test('exits 0 and prints the summary table when there are only warnings', async () => {
      const paths = await builtProject({ hi: { ...GOOD.hi, 'app.title': undefined, 'app.spaced': 'लोड हो रहा है…' }, ar: GOOD.ar });
      const result = await run(CHECK_CLI, args(paths));
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /^Locale\s+Keys\s+Done\s+Missing\s+Errors\s+Warnings$/m);
      assert.match(result.stdout, /^hi\s+12\/13\s+92%\s+1\s+0\s+2$/m);
      assert.match(result.stdout, /^ar\s+13\/13\s+100%\s+0\s+0\s+0$/m);
      assert.match(result.stdout, /warning hi app\.spaced \[whitespace\]/);
      assert.doesNotMatch(result.stdout, /\[missing-key\]/, 'missing keys are only counted by default');
      assert.match(result.stdout, /0 error\(s\), 2 warning\(s\) in 3 locale\(s\)/);
      const verbose = await run(CHECK_CLI, args(paths, '--verbose'));
      assert.match(verbose.stdout, /warning hi app\.title \[missing-key\]/);
    });

    test('exits 1 when there are errors and says where', async () => {
      const paths = await builtProject({ hi: { ...GOOD.hi, 'app.greeting': 'नमस्ते, {नाम}!' } });
      const result = await run(CHECK_CLI, args(paths));
      assert.equal(result.code, 1);
      assert.match(result.stdout, /error\s+hi app\.greeting \[args-mismatch\]/);
      assert.match(result.stdout, /^hi\s+13\/13\s+100%\s+0\s+1\s+0$/m);
    });

    test('--locale checks one locale', async () => {
      const paths = await builtProject({ hi: { ...GOOD.hi, 'app.greeting': 'नमस्ते!' }, ja: GOOD.ja });
      const result = await run(CHECK_CLI, args(paths, '--locale', 'ja'));
      assert.equal(result.code, 0);
      assert.doesNotMatch(result.stdout, /^hi\s/m);
      assert.match(result.stdout, /^ja\s/m);
      const unknown = await run(CHECK_CLI, args(paths, '--locale', 'sw'));
      assert.equal(unknown.code, 1);
      assert.match(unknown.stderr, /no catalogue for locale "sw"/);
    });

    test('--json prints machine-readable results and keeps the exit status', async () => {
      const paths = await builtProject({ ru: { ...GOOD.ru, 'app.files': '{count, plural, one {# файл} other {# файла}}', 'app.title': undefined } });
      const result = await run(CHECK_CLI, args(paths, '--json'));
      assert.equal(result.code, 1);
      const parsed = JSON.parse(result.stdout);
      assert.deepEqual(Object.keys(parsed).sort(), ['errors', 'locales', 'warnings']);
      assert.deepEqual(parsed.errors.map(({ locale, key, code }) => [locale, key, code]), [['ru', 'app.files', 'plural-missing-category']]);
      assert.deepEqual(parsed.warnings.map(({ locale, key, code }) => [locale, key, code]), [['ru', 'app.title', 'missing-key']]);
      const clean = await run(CHECK_CLI, args(await builtProject({ ja: GOOD.ja }), '--json'));
      assert.equal(clean.code, 0);
      assert.deepEqual(JSON.parse(clean.stdout).errors, []);
    });

    test('works before the catalogue has been built, straight from the sources', async () => {
      const paths = await builtProject({ hi: GOOD.hi });
      await fs.rm(paths.catalogFile);
      const result = await run(CHECK_CLI, args(paths));
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /^hi\s+13\/13/m);
    });

    test('exits 2 on an unknown option', async () => {
      const result = await run(CHECK_CLI, ['--fix']);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /unknown option --fix/);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// The repository's own strings
// ---------------------------------------------------------------------------------------------
describe('the app\'s own catalogue', () => {
  test('sources build and the shipped locales have no errors', async (context) => {
    const sourceDir = path.join(REPO, 'i18n/source');
    if (!(await exists(sourceDir))) { context.skip('no i18n/source yet'); return; }
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'l10n-i18n-repo-'));
    temporaryDirs.push(root);
    const outDir = path.join(root, 'locales');
    const catalogFile = path.join(root, 'catalog.json');
    // Shipped translations are checked against a fresh build, so a stale web/locales/en.json cannot hide a problem.
    await fs.mkdir(outDir, { recursive: true });
    const shipped = path.join(REPO, 'web/locales');
    if (await exists(shipped)) {
      for (const file of await fs.readdir(shipped)) {
        if (file.endsWith('.json') && file !== 'index.json' && file !== 'en.json') await fs.copyFile(path.join(shipped, file), path.join(outDir, file));
      }
    }
    const built = await build({ sourceDir, outDir, catalogFile });
    assert.ok(built.messages > 0);
    assert.equal(built.locales[0].tag, 'en');
    const result = await check({ localesDir: outDir, catalogFile });
    assert.deepEqual(result.errors.map((issue) => `${issue.locale} ${issue.key} [${issue.code}] ${issue.message}`), []);
  });
});
