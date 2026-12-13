/**
 * #921: every keystroke the iOS UI tests type goes through the one helper
 * that waits for the field's keyboard focus first. `typeText` on a field
 * without focus fails at once ("Neither element nor any descendant has
 * keyboard focus"), and a tap can land while the form scrolls, so a bare
 * `field.tap(); field.typeText(...)` is a flake (testStartCookListOpenStop
 * on main, iOS run 49055291486).
 *
 * A repo-tooling invariant that lives here for the same reason as
 * ios-workflow-gate.spec.ts: api-interfaces runs in CI's lint-and-test
 * matrix, and the iOS targets run only on a Mac. It reads the Swift sources.
 */
import * as fs from 'fs';
import * as path from 'path';

const IOS = path.resolve(__dirname, '../../../../apps/ios');
const TARGETS = ['MeatGeekUITests', 'MeatGeekLiveUITests'];

/** The Swift files of the UI test targets, relative to apps/ios. */
function swiftFiles(): string[] {
  return TARGETS.flatMap(target =>
    fs
      .readdirSync(path.join(IOS, target))
      .filter(name => name.endsWith('.swift'))
      .map(name => `${target}/${name}`)
  );
}

/** The source without `//` comments, so a comment naming typeText does not count. */
function code(file: string): string {
  return fs
    .readFileSync(path.join(IOS, file), 'utf8')
    .split('\n')
    .map(line => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

/** The body of the function whose declaration starts with `declaration`, to its closing brace at 4 spaces. */
function body(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n    }\n', start);
  return source.slice(start, end);
}

/** Each `.typeText(` call in `source`, as the text of its line. */
function typeTextLines(source: string): string[] {
  return source
    .split('\n')
    .filter(line => line.includes('.typeText('))
    .map(line => line.trim());
}

describe('iOS UI tests type only once the field has keyboard focus (#921)', () => {
  it('calls typeText only inside the focus-waiting helpers, and Return after a checked paste', () => {
    const calls = swiftFiles().flatMap(file =>
      typeTextLines(code(file)).map(line => `${file}: ${line}`)
    );
    expect(calls.sort()).toEqual(
      [
        // MeatGeekUITests' `type(_:into:_:caret:in:)`.
        'MeatGeekUITests/MeatGeekUITests.swift: field.typeText(text)',
        // The live proof's `Live.type`.
        'MeatGeekLiveUITests/LiveDriver.swift: field.typeText(text)',
        // Return on Microsoft's sign-in pages, each straight after
        // `Live.paste`, which returns only once the field holds the value.
        'MeatGeekLiveUITests/MicrosoftSignIn.swift: app.typeText("\\n")',
        'MeatGeekLiveUITests/MicrosoftSignIn.swift: app.typeText("\\n")',
        'MeatGeekLiveUITests/MicrosoftSignIn.swift: app.typeText("\\n")',
      ].sort()
    );
  });

  it('MeatGeekUITests types after waiting for focus and a keyboard, re-tapping once', () => {
    const helper = body(code('MeatGeekUITests/MeatGeekUITests.swift'), 'func type(');
    const typed = helper.indexOf('field.typeText(text)');
    expect(helper.indexOf('waitUntilFocused(field, what)')).toBeGreaterThan(-1);
    expect(helper.indexOf('waitUntilFocused(field, what)')).toBeLessThan(typed);
    expect(helper.indexOf('app.keyboards.firstMatch')).toBeGreaterThan(-1);
    expect(helper.indexOf('app.keyboards.firstMatch')).toBeLessThan(typed);
    expect(helper).toMatch(/!= \.completed \{ tap\(\) \}/);
  });

  it('the live proof types after waiting for focus and a keyboard, re-tapping once', () => {
    const helper = body(code('MeatGeekLiveUITests/LiveDriver.swift'), 'static func type(');
    const typed = helper.indexOf('field.typeText(text)');
    expect(helper).toContain('hasKeyboardFocus == true');
    expect(helper).toContain('app.keyboards.firstMatch.exists');
    expect(helper).toMatch(/LiveBound\.focusRetap\), ready\) \{ field\.tap\(\) \}/);
    expect(helper.indexOf('LiveBound.app), ready)')).toBeGreaterThan(-1);
    expect(helper.indexOf('LiveBound.app), ready)')).toBeLessThan(typed);
  });
});
