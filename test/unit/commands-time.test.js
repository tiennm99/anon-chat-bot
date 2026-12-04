import { describe, expect, it } from 'vitest';
import { COMMANDS, helpText, menuCommands, parseCommand } from '../../tgcloud/lib/commands.js';
import { fromDay, parseDays } from '../../tgcloud/lib/stats.js';
import { dayKey, localMidnight, localStamp, offsetLabel } from '../../tgcloud/lib/time.js';
import { T0 } from '../helpers.js';

describe('parseCommand', () => {
  it('parses a known command with its arguments, in any case', () => {
    expect(parseCommand('/whois  Calm Fox ')).toEqual({ name: 'whois', args: 'Calm Fox', scope: 'owner' });
    expect(parseCommand('/START')).toEqual({ name: 'start', args: '', scope: 'member' });
    expect(parseCommand('/setnickname 🦊\nLine')).toMatchObject({ args: '🦊\nLine' });
  });

  it('ignores unknown commands, plain text and non-strings', () => {
    expect(parseCommand('/foo')).toBeNull();
    expect(parseCommand('hello /start')).toBeNull();
    expect(parseCommand(undefined)).toBeNull();
  });

  it('accepts @username only for this bot', () => {
    expect(parseCommand('/start@otherbot')).toBeNull();
    expect(parseCommand('/start@ThisBot', 'thisbot')).toMatchObject({ name: 'start' });
    expect(parseCommand('/start@otherbot', 'thisbot')).toBeNull();
  });
});

describe('menus and help', () => {
  it('lists member commands for everyone and all commands for the owner', () => {
    const member = menuCommands(false).map((c) => c.command);
    expect(member).toEqual(COMMANDS.filter((c) => c.scope === 'member').map((c) => c.command));
    expect(menuCommands(true)).toHaveLength(COMMANDS.length);
    for (const c of COMMANDS) {
      expect(c.description.length).toBeGreaterThanOrEqual(3);
      expect(c.description.length).toBeLessThanOrEqual(256);
    }
  });

  it('leaves /start out of help and owner commands out of the member help', () => {
    expect(helpText(false)).not.toContain('/start');
    expect(helpText(false)).not.toContain('/ban');
    expect(helpText(true)).toContain('/ban &lt;nickname&gt;: remove a member');
  });
});

describe('local time', () => {
  it('keys the day at the configured offset', () => {
    const lateUtc = Date.UTC(2026, 0, 15, 23, 30) / 1000;
    expect(dayKey(lateUtc, 0)).toBe('2026-01-15');
    expect(dayKey(lateUtc, 420)).toBe('2026-01-16');
    expect(dayKey(Date.UTC(2026, 0, 15, 0, 30) / 1000, -300)).toBe('2026-01-14');
  });

  it('finds local midnight at positive, zero and negative offsets', () => {
    expect(localMidnight(T0, 0)).toBe(Date.UTC(2026, 0, 15) / 1000);
    expect(localMidnight(T0, 420)).toBe(Date.UTC(2026, 0, 14, 17) / 1000);
    expect(localMidnight(T0, -600)).toBe(T0);
    expect(localMidnight(T0 - 1, -600)).toBe(T0 - 86400);
    const midnight = Date.UTC(2026, 0, 15) / 1000;
    expect(localMidnight(midnight, 0)).toBe(midnight);
    expect(localMidnight(midnight - 1, 0)).toBe(midnight - 86400);
  });

  it('formats stamps and offsets', () => {
    expect(localStamp(T0, 90)).toEqual({ year: '2026', month: '01', day: '15', time: '11:30' });
    expect(offsetLabel(420)).toBe('UTC+07:00');
    expect(offsetLabel(-90)).toBe('UTC-01:30');
    expect(offsetLabel(0)).toBe('UTC+00:00');
  });
});

describe('/stats days', () => {
  it('defaults to 30, clamps to 90, reads 0 as all kept data', () => {
    expect(parseDays('')).toEqual({ days: 30, all: false });
    expect(parseDays('7')).toEqual({ days: 7, all: false });
    expect(parseDays('500')).toEqual({ days: 90, all: false });
    expect(parseDays('0')).toEqual({ days: 90, all: true });
    expect(parseDays('-1')).toBeNull();
    expect(parseDays('1.5')).toBeNull();
  });

  it('counts today as the first of the days', () => {
    expect(fromDay(T0, 1)).toBe('2026-01-15');
    expect(fromDay(T0, 30)).toBe('2025-12-17');
  });
});
