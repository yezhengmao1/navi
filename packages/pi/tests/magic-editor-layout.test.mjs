import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load, tui } from './helpers.mjs';

const { default: registerEditor } = await load('editor-footer');
const { mentionAutocomplete } = await load('session-mention');

const BG_ANSI = '\x1b[48;2;30;32;36m';

function createMagicEditor({ rows = 40, sessions = null, style = text => text } = {}) {
  const handlers = new Map();
  const identity = s => s;
  const editorTheme = {
    borderColor: identity,
    selectList: {
      selectedPrefix: identity,
      selectedText: identity,
      description: identity,
      scrollInfo: identity,
      noMatch: identity,
    },
  };
  let editor;
  const ctx = {
    mode: 'tui',
    hasUI: true,
    ui: {
      theme: {
        fg: (_, text) => text,
        bg: (_, text) => text,
        bold: text => text,
        style,
        getBgAnsi: name => (name === 'userMessageBg' ? BG_ANSI : ''),
      },
      setEditorComponent(factory) {
        editor = factory(
          { requestRender() {}, terminal: { rows } },
          editorTheme,
          { matches: () => false },
        );
      },
      setFooter() {},
      setWorkingMessage() {},
    },
  };
  registerEditor({
    on(name, handler) { handlers.set(name, handler); },
    events: {
      on() { return () => {}; },
      emit(name, event) {
        if (sessions && name === 'magic-ui:session-completion') {
          event.provider = mentionAutocomplete(event.provider, async () => sessions, () => []);
        }
      },
    },
  });
  handlers.get('session_start')({}, ctx);
  editor.focused = true;
  return editor;
}

function mouse(type, x, y, width, height, extra = {}) {
  return {
    type,
    button: type === 'wheel' ? 'none' : 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
    ...extra,
  };
}

function plainLines(lines) {
  return lines.map(line => tui.stripTerminalSequences(line));
}

const paste = (editor, text) => editor.handleInput(`\x1b[200~${text}\x1b[201~`);
const picture = '/some/other/home/files/t8x/herdr-paste-1797342887507254200.png';

test('only real paste labels are light blue, even across wraps and under the cursor', () => {
  const blue = '\x1b[38;2;137;207;255m';
  const reset = '\x1b[39m';
  const editor = createMagicEditor({ style(text, { fg }) {
    assert.deepEqual(fg, tui.rgbColor(137, 207, 255));
    return blue + text + reset;
  } });
  editor.setText('[图片]');
  paste(editor, picture);
  paste(editor, 'x'.repeat(300));
  editor.handleInput('尾');
  const line = editor.render(40)[2];
  assert.ok(line.includes(`[图片]${blue}[图片]${reset}${blue}[300字]${reset}尾`));
  assert.ok(line.includes(BG_ANSI));
  editor.handleInput('\x1b[D');
  editor.handleInput('\x1b[D');
  for (const width of [9, 15, 40]) {
    const rows = editor.render(width);
    assert.ok(rows.every(row => tui.visibleWidth(row) <= width));
    assert.equal(rows.filter(row => row.includes(tui.CURSOR_MARKER)).length, 1);
    const colored = rows.flatMap(row => [...row.matchAll(/\x1b\[38;2;137;207;255m(.*?)\x1b\[39m/g)]);
    assert.equal(colored.map(m => tui.stripTerminalSequences(m[1])).join(''), '[图片][300字]');
  }
  assert.equal(editor.getExpandedText(), `[图片]${picture}${'x'.repeat(300)}尾`);
});

test('image pastes render compactly, delete as one unit and submit the original path', () => {
  const editor = createMagicEditor();
  editor.handleInput('看');
  paste(editor, picture);
  editor.insertTextAtCursor('/tmp/pi-clipboard-abcd.webp');
  assert.match(plainLines(editor.render(30))[2], /看\[图片\]\[图片\]/);
  editor.handleInput('\x7f');
  assert.equal(editor.getExpandedText(), `看${picture}`);
  editor.handleInput('\x7f');
  assert.equal(editor.getText(), '看');
  editor.handleInput('\x1f');
  editor.handleInput('说明');
  let submitted;
  editor.onSubmit = value => { submitted = value; };
  editor.handleInput('\r');
  assert.equal(submitted, `看${picture}说明`);
});

test('large pastes keep their contents, even with equal counts, split events and literal labels', () => {
  const editor = createMagicEditor();
  const first = '🙂'.repeat(320), second = '字'.repeat(320);
  paste(editor, '[图片][320字]');
  editor.handleInput(`\x1b[200~${first.slice(0, 10)}`);
  editor.handleInput(`${first.slice(10)}\x1b[201~`);
  editor.insertTextAtCursor(second);
  paste(editor, 'x\n'.repeat(12));
  assert.match(plainLines(editor.render(64))[2], /\[图片\]\[320字\]\[320字\]\[320字\]\[24字\]/);
  assert.equal(editor.getExpandedText(), `[图片][320字]${first}${second}${'x\n'.repeat(12)}`);
  editor.handleInput('\x1b[D');
  editor.handleInput('\x7f');
  assert.equal(editor.getExpandedText(), `[图片][320字]${first}${'x\n'.repeat(12)}`);
  editor.handleInput('\x7f');
  editor.handleInput('\x7f');
  assert.equal(editor.getExpandedText(), `[图片][320字${'x\n'.repeat(12)}`);
});

test('clicks around a compact paste preserve cursor positions and never split a marker', () => {
  const editor = createMagicEditor();
  paste(editor, picture);
  editor.handleInput('abc');
  for (const width of [12, 16, 60]) {
    const rows = editor.render(width);
    assert.ok(rows.every(line => tui.visibleWidth(line) <= width));
    assert.equal(rows.filter(line => line.includes(tui.CURSOR_MARKER)).length, 1);
  }
  const rows = editor.render(20);
  assert.equal(rows.length, 5);
  editor.handleMouse(mouse('click', 9, 2, 20, rows.length));
  editor.handleInput('\x7f');
  assert.equal(editor.getExpandedText(), 'abc');
});

test('plain Herdr input folds on completion while short text and regular filenames stay editable', () => {
  const editor = createMagicEditor();
  for (const ch of picture) editor.handleInput(ch);
  assert.match(plainLines(editor.render(30))[2], /\[图片\]/);
  editor.handleInput('\x7f');
  assert.equal(editor.getText(), '');
  paste(editor, '见 README 和 example.png');
  editor.handleInput('\x7f');
  assert.equal(editor.getExpandedText(), '见 README 和 example.pn');
});

test('folding thresholds count Unicode code points and do not conceal commands or ordinary typing', () => {
  const editor = createMagicEditor();
  for (const text of ['🙂'.repeat(299), 'a\n'.repeat(6) + 'a', '/help compare /tmp/plot.png']) {
    paste(editor, text);
    assert.equal(editor.getText(), text);
    editor.setText('');
  }
  for (const text of ['a'.repeat(300), 'a\n'.repeat(7) + 'a', '文'.repeat(1100)]) {
    paste(editor, text);
    assert.ok(plainLines(editor.render(24))[2].includes(`[${text.length}字]`));
    assert.equal(editor.getExpandedText(), text);
    editor.handleInput('\x7f');
    assert.equal(editor.getText(), '');
  }
  for (const ch of 'a'.repeat(310)) editor.handleInput(ch);
  assert.equal(editor.getText(), 'a'.repeat(310));
});

test('an image inserted in the middle can be removed from either side without changing adjacent text', () => {
  const editor = createMagicEditor();
  editor.setText('左右');
  editor.handleInput('\x1b[D');
  paste(editor, '"/tmp/my screenshot.png" ');
  const rows = editor.render(30);
  assert.match(plainLines(rows)[2], /左\[图片\]右/);
  assert.equal(editor.getExpandedText(), '左"/tmp/my screenshot.png" 右');
  editor.handleMouse(mouse('click', 7, 2, 30, rows.length));
  editor.handleInput('\x1b[3~');
  assert.equal(editor.getExpandedText(), '左右');
});

test('pasted text that looks like another paste marker stays literal on submit', () => {
  const editor = createMagicEditor();
  const text = 'A'.repeat(1001) + '[paste #2]';
  paste(editor, text);
  paste(editor, picture);
  let submitted;
  editor.onSubmit = value => { submitted = value; };
  editor.handleInput('\r');
  assert.equal(submitted, text + picture);
});

test('border-like user lines stay inside the box without breaking layout or leaking sentinels', () => {
  const editor = createMagicEditor();
  editor.setText('first\n────\nlast');
  const width = 30;
  const rendered = editor.render(width);
  const plain = plainLines(rendered);

  // Outer layout: "", top pad, 3 content lines, bottom pad, ""
  assert.equal(rendered.length, 7);
  assert.equal(plain[0], '');
  assert.equal(plain[6], '');
  for (let row = 1; row <= 5; row++) {
    assert.ok(rendered[row].includes(BG_ANSI), `row ${row} should stay inside the input box`);
    assert.equal(tui.visibleWidth(rendered[row]), width);
  }
  assert.ok(plain[2].startsWith(' > first'));
  assert.ok(plain[3].startsWith('   ────'));
  assert.ok(plain[4].startsWith('   last'));
  assert.ok(rendered.every(line => !line.includes('magic-ui:')));

  // Clicking 'l' of 'last' on row 4 places cursor at line 2, col 0.
  const result = editor.handleMouse(mouse('click', 3, 4, width, rendered.length));
  assert.deepEqual(result, { handled: true, focus: true });
  assert.deepEqual(editor.getCursor(), { line: 2, col: 0 });

  // Single border-like line and fake scroll indicator lines also remain inside the box.
  editor.setText('────');
  const single = editor.render(width);
  assert.equal(single.length, 5);
  assert.ok(single[2].includes(BG_ANSI));
  assert.ok(plainLines(single)[2].startsWith(' > ────'));

  editor.setText('first\n─── ↓ 3 more ───\n─── ↑ 2 more ───\nlast');
  const scrollLike = editor.render(width);
  assert.equal(scrollLike.length, 8);
  assert.equal(plainLines(scrollLike)[0], '');
  assert.equal(plainLines(scrollLike)[7], '');
  for (let row = 1; row <= 6; row++) {
    assert.ok(scrollLike[row].includes(BG_ANSI), `row ${row} should stay inside the input box`);
  }
  assert.ok(plainLines(scrollLike)[5].startsWith('   last'));
});

test('scrolled multiline editor with border-like lines keeps exact box bounds and click targets', () => {
  // rows = 16 -> maxVisibleLines = max(5, floor(16 * 0.3)) = 5
  const editor = createMagicEditor({ rows: 16 });
  const textLines = Array.from({ length: 10 }, (_, i) => (i === 7 ? '────' : `line${i}`));
  editor.setText(textLines.join('\n'));
  const width = 24;
  const rendered = editor.render(width);
  const plain = plainLines(rendered);

  // Visible window is lines 5..9 (5 lines) -> 5 + 4 = 9 rows total.
  assert.equal(rendered.length, 9);
  assert.ok(plain[2].startsWith(' > line5'));
  assert.ok(plain[4].startsWith('   ────'));
  assert.ok(plain[6].startsWith('   line9'));
  assert.ok(rendered.every(line => !line.includes('magic-ui:')));

  // Click '5' in 'line5' (x = 3 + 4 = 7, y = 2) -> logical line 5, col 4.
  editor.handleMouse(mouse('click', 7, 2, width, rendered.length));
  assert.deepEqual(editor.getCursor(), { line: 5, col: 4 });

  // Click 3rd '─' in '────' (x = 3 + 2 = 5, y = 4) -> logical line 7, col 2.
  editor.handleMouse(mouse('click', 5, 4, width, rendered.length));
  assert.deepEqual(editor.getCursor(), { line: 7, col: 2 });
});

test('handleMouse maps ASCII and CJK body clicks accurately without prompt off-by-one', () => {
  const editor = createMagicEditor();
  const width = 30;
  editor.setText('abc');
  const rendered = editor.render(width);
  const plain = plainLines(rendered);
  assert.equal(plain[2].slice(0, 6), ' > abc');

  // 'a' is at x = 3, 'b' at x = 4, 'c' at x = 5, past end at x = 6.
  for (const [x, expectedCol] of [[0, 0], [1, 0], [2, 0], [3, 0], [4, 1], [5, 2], [6, 3], [15, 3]]) {
    const res = editor.handleMouse(mouse('click', x, 2, width, rendered.length));
    assert.deepEqual(res, { handled: true, focus: true });
    assert.deepEqual(editor.getCursor(), { line: 0, col: expectedCol }, `click at x=${x}`);
  }

  // Exterior blank gaps ignore mouse; colored top/bottom box padding focuses without moving cursor.
  editor.handleMouse(mouse('click', 4, 2, width, rendered.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
  assert.equal(editor.handleMouse(mouse('click', 3, 0, width, rendered.length)), undefined);
  assert.equal(editor.handleMouse(mouse('click', 3, 4, width, rendered.length)), undefined);
  assert.deepEqual(editor.handleMouse(mouse('click', 3, 1, width, rendered.length)), { handled: true, focus: true });
  assert.deepEqual(editor.handleMouse(mouse('click', 3, 3, width, rendered.length)), { handled: true, focus: true });
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });

  // Non-click gestures on body remain unhandled so screen-level drag selection works.
  assert.equal(editor.handleMouse(mouse('press', 3, 2, width, rendered.length)), undefined);
  assert.equal(editor.handleMouse(mouse('drag', 5, 2, width, rendered.length)), undefined);
  assert.equal(editor.handleMouse(mouse('wheel', 3, 2, width, rendered.length, { wheelDelta: 1 })), undefined);

  // Mixed ASCII + double-width CJK: " > a你b好"
  // x: 3='a', 4..5='你', 6='b', 7..8='好', 9=after '好'
  editor.setText('a你b好');
  const cjkRendered = editor.render(width);
  for (const [x, expectedCol] of [[3, 0], [4, 1], [5, 1], [6, 2], [7, 3], [8, 3], [9, 4]]) {
    editor.handleMouse(mouse('click', x, 2, width, cjkRendered.length));
    assert.deepEqual(editor.getCursor(), { line: 0, col: expectedCol }, `CJK click at x=${x}`);
  }
});

test('body clicks and native autocomplete mouse coordinates are distinguished accurately', async () => {
  const editor = createMagicEditor();
  editor.setAutocompleteProvider(new tui.CombinedAutocompleteProvider([
    { name: 'help', description: 'Show help' },
    { name: 'clear', description: 'Clear transcript' },
    { name: 'model', description: 'Switch model' },
  ], '/tmp'));

  const width = 40;
  editor.handleInput('/');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(editor.isShowingAutocomplete(), true);

  const rendered = editor.render(width);
  const plain = plainLines(rendered);
  // 1 content line -> rows 0..4 are box + gaps; rows 5..7 are the 3 native autocomplete items.
  assert.equal(rendered.length, 8);
  assert.equal(plain[4], '');
  assert.match(plain[5], /help/);
  assert.match(plain[6], /clear/);
  assert.match(plain[7], /model/);
  assert.ok(rendered.every(line => tui.visibleWidth(line) <= width));

  // Verify autocomplete list receives local x = screenX - (outer gutter 1 + native padding 1), not body's -3.
  const seenListEvents = [];
  const list = editor.autocompleteList;
  const origHandleMouse = list.handleMouse.bind(list);
  list.handleMouse = event => {
    seenListEvents.push({ type: event.type, x: event.x, y: event.y, width: event.width });
    return origHandleMouse(event);
  };

  // Click on body '/' at x = 3, y = 2 -> cursor moves to col 0 (before '/'), NOT col 1.
  editor.handleMouse(mouse('click', 3, 2, width, rendered.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
  assert.equal(seenListEvents.length, 0);

  // Move cursor back to end of '/' so autocomplete stays active on the slash token.
  editor.handleMouse(mouse('click', 4, 2, width, rendered.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
  await new Promise(resolve => setTimeout(resolve, 60));

  // Re-attach spy if updateAutocomplete recreated the list.
  const activeList = editor.autocompleteList;
  const activeOrig = activeList.handleMouse.bind(activeList);
  activeList.handleMouse = event => {
    seenListEvents.push({ type: event.type, x: event.x, y: event.y, width: event.width });
    return activeOrig(event);
  };

  // Bottom gap (y = 4) and below autocomplete (y = 8) are unhandled.
  assert.equal(editor.handleMouse(mouse('click', 5, 4, width, rendered.length)), undefined);
  assert.equal(editor.handleMouse(mouse('click', 5, 8, width, rendered.length)), undefined);

  // Wheel on first autocomplete row (y = 5, x = 6) forwards y = 0, x = 4, width = 36.
  const wheelRes = editor.handleMouse(mouse('wheel', 6, 5, width, rendered.length, { wheelDelta: 1 }));
  assert.equal(wheelRes?.handled, true);
  assert.equal(wheelRes?.focus, true);
  assert.deepEqual(seenListEvents[0], { type: 'wheel', x: 4, y: 0, width: width - 4 });

  // Press + click on second autocomplete item (y = 6, 'clear') applies '/clear '.
  const pressRes = editor.handleMouse(mouse('press', 5, 6, width, rendered.length));
  assert.deepEqual(pressRes, { handled: true, focus: true });
  const clickRes = editor.handleMouse(mouse('click', 5, 6, width, rendered.length));
  assert.deepEqual(clickRes, { handled: true, focus: true });
  assert.deepEqual(seenListEvents[1], { type: 'press', x: 3, y: 1, width: width - 4 });
  assert.deepEqual(seenListEvents[2], { type: 'click', x: 3, y: 1, width: width - 4 });
  assert.equal(editor.getText(), '/clear ');
  assert.equal(editor.isShowingAutocomplete(), false);

  // Stale click below bottomGap before the next render must not be swallowed.
  assert.equal(editor.handleMouse(mouse('click', 5, 6, width, rendered.length)), undefined);
});

test('border-like lines below an active slash autocomplete keep box and completion rows separated', async () => {
  const editor = createMagicEditor();
  editor.setAutocompleteProvider(new tui.CombinedAutocompleteProvider([
    { name: 'help', description: 'Show help' },
    { name: 'clear', description: 'Clear transcript' },
  ], '/tmp'));

  const width = 36;
  editor.setText('\n────\nlast');
  const initial = editor.render(width);
  editor.handleMouse(mouse('click', 3, 2, width, initial.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });

  editor.handleInput('/');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(editor.isShowingAutocomplete(), true);

  const rendered = editor.render(width);
  const plain = plainLines(rendered);
  // 3 content lines ('/', '────', 'last') -> rows 1..5 inside box, row 6 gap, rows 7..8 autocomplete.
  assert.equal(rendered.length, 9);
  for (let row = 1; row <= 5; row++) {
    assert.ok(rendered[row].includes(BG_ANSI), `row ${row} inside box`);
  }
  assert.ok(plain[2].startsWith(' > /'));
  assert.ok(plain[3].startsWith('   ────'));
  assert.ok(plain[4].startsWith('   last'));
  assert.equal(plain[6], '');
  assert.match(plain[7], /help/);
  assert.match(plain[8], /clear/);

  // Clicking 2nd autocomplete item (row 8) applies '/clear ' onto line 0 while keeping lines 1..2 intact.
  editor.handleMouse(mouse('press', 5, 8, width, rendered.length));
  editor.handleMouse(mouse('click', 5, 8, width, rendered.length));
  assert.equal(editor.getText(), '/clear \n────\nlast');
  assert.equal(editor.isShowingAutocomplete(), false);
});

test('mention completion card ignores card clicks while body clicks remain aligned', async () => {
  const editor = createMagicEditor({
    sessions: [{ id: 's1', name: '训练记录', cwd: '/work', firstMessage: '' }],
  });
  editor.setAutocompleteProvider(new tui.CombinedAutocompleteProvider([], '/tmp'));

  const width = 50;
  editor.handleInput('$');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(editor.isShowingAutocomplete(), true);

  const rendered = editor.render(width);
  assert.ok(rendered.some(line => line.includes('训练记录')));

  // Card rows below bottomGap (y >= 5) remain keyboard-only.
  assert.equal(editor.handleMouse(mouse('click', 6, 5, width, rendered.length)), undefined);
  assert.equal(editor.handleMouse(mouse('click', 6, 7, width, rendered.length)), undefined);
  assert.equal(editor.getText(), '$');

  // Body click on '$' at x = 3, y = 2 still places cursor before '$'.
  const bodyRes = editor.handleMouse(mouse('click', 3, 2, width, rendered.length));
  assert.deepEqual(bodyRes, { handled: true, focus: true });
  assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
});

test('narrow widths and full-width end-of-line cursors stay within bounds and click accurately', () => {
  const editor = createMagicEditor();

  // Width < 6 falls back to native Editor without leaking sentinels and keeps native mouse coords.
  editor.setText('abc');
  for (const width of [2, 3, 4, 5]) {
    const lines = editor.render(width);
    assert.ok(lines.length >= 3);
    assert.ok(lines.every(line => tui.visibleWidth(line) <= width), `width=${width}`);
    assert.ok(lines.every(line => !line.includes('magic-ui:')), `width=${width}`);
  }
  const native5 = editor.render(5);
  // At width = 5, native paddingX = 1, so 'a' is at x = 1, 'b' at x = 2, 'c' at x = 3 on y = 1.
  editor.handleMouse(mouse('click', 1, 1, 5, native5.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
  editor.handleMouse(mouse('click', 2, 1, 5, native5.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });

  // Width = 6 (minimum styled box width: contentWidth = 2) handles CJK wrapping and clicks cleanly.
  editor.setText('你好');
  const narrow6 = editor.render(6);
  assert.equal(narrow6.length, 6); // "", pad, " > 你 ", "   好[ ]", pad, ""
  assert.ok(narrow6.every(line => tui.visibleWidth(line) <= 6));
  assert.ok(narrow6[3].includes(tui.CURSOR_MARKER), 'end-of-line cursor marker preserved at narrow width');

  editor.handleMouse(mouse('click', 3, 2, 6, narrow6.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
  editor.handleMouse(mouse('click', 4, 2, 6, narrow6.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
  editor.handleMouse(mouse('click', 3, 3, 6, narrow6.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 1 });
  editor.handleMouse(mouse('click', 5, 3, 6, narrow6.length));
  assert.deepEqual(editor.getCursor(), { line: 0, col: 2 });

  // Full-width ASCII and CJK lines at width = 10 (contentWidth = 6) keep CURSOR_MARKER at EOL.
  for (const sample of ['abcdef', '你好世', '']) {
    editor.setText(sample);
    const lines = editor.render(10);
    assert.ok(lines.every(line => tui.visibleWidth(line) <= 10), `sample=${JSON.stringify(sample)}`);
    assert.ok(lines[2].includes(tui.CURSOR_MARKER), `cursor marker preserved for ${JSON.stringify(sample)}`);
  }
});
