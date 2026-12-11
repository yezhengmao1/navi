import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load, tui } from './helpers.mjs';

const { default: registerEditor } = await load('editor-footer');
const { mentionAutocomplete } = await load('session-mention');

const BG_ANSI = '\x1b[48;2;30;32;36m';

function createMagicEditor({ rows = 40, sessions = null } = {}) {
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
        style: text => text,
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
