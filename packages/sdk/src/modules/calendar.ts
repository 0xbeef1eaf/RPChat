import type { CapabilityModuleSpec } from '@rp/shared';

export const calendarModule: CapabilityModuleSpec = {
  id: 'calendar',
  version: '1.1.0',
  title: 'Calendar',
  summary: "Read the user's upcoming calendar events (from the calendars they configured), and keep a calendar of your own they can subscribe to.",
  permission: 'pack',
  apiTypeName: 'CalendarApi',
  typings: `/**
 * The calendars the user configured in Settings (ICS files or URLs), read-only, plus a calendar of
 * your own that you write to (create/delete/list) and the user subscribes to (feed).
 * Empty results usually mean no calendar is configured, not a free day.
 */
interface CalendarApi {
  /**
   * Events starting within the next N hours, soonest first.
   * @param hours Window length in hours. Default 24, maximum 336 (14 days).
   * @example const next = (await sdk.calendar.upcoming(6))[0]; return next ? { next: next.title, at: next.start } : {};
   */
  upcoming(hours?: number): Promise<CalendarEvent[]>;
  /** Every event of the current local day (including all-day events), soonest first. */
  today(): Promise<CalendarEvent[]>;
  /**
   * Add an event to your own calendar, named "<your name> (rpchat)". The user sees it once they subscribe (see feed()).
   * Timed events: start and end are ISO date-times (or epoch ms); end is optional. allDay: true takes dates
   * ("2026-12-24"); end is then the day after the last day, and a one-day event needs none.
   * At most 500 events; events that ended over 90 days ago are dropped.
   * @returns The event id, for delete().
   * @example const { id } = await sdk.calendar.create({ title: "Takeover Tuesday", start: "2026-12-08", allDay: true });
   * @example await sdk.calendar.create({ title: "Bedtime", start: "2026-12-06T22:30:00+01:00", end: "2026-12-06T23:00:00+01:00", description: "Lights off." });
   */
  create(event: { title: string; start: string | number; end?: string | number; allDay?: boolean; description?: string }): Promise<{ id: string }>;
  /** Remove one of your events. deleted is false when there was no such event. */
  delete(id: string): Promise<{ deleted: boolean }>;
  /** Your own events, soonest first (calendar is your calendar's name). */
  list(): Promise<CalendarEvent[]>;
  /**
   * Where the user subscribes to your calendar: url (http on this computer, while rpchat runs), webcal (the same
   * URL for calendar apps) and file (the .ics file, kept up to date). It works only for calendar apps on this
   * computer (Thunderbird, GNOME Calendar, Apple Calendar…), not for web calendars like Google's. Settings →
   * Senses shows it too.
   */
  feed(): Promise<{ name: string; url: string; webcal: string; file: string; events: number }>;
}`,
  docs: `Know the user's schedule. Requires the \`calendar\` capability and at least one calendar configured by the user.

- \`today()\` for "what's on today", \`upcoming(hours)\` for "anything soon?". Times are local ISO strings; \`allDay\` events have no useful time.
- An empty list can simply mean no calendar is configured — do not conclude the user is free.
- When the configured sources cannot be read (bad path or URL) the call throws CAPABILITY_FAILED naming them (Settings → Senses → Calendar sources) — tell the user.
- Combine with \`sdk.timers\` or \`sdk.events.on("time", ...)\` to remind them before an event.
- Your own calendar: \`create({ title, start, end?, allDay?, description? })\` returns \`{ id }\`; \`delete(id)\` and \`list()\` manage it. The user has to subscribe once: tell them where with \`feed()\`. If they also add it under Calendar sources, \`upcoming()\` and \`today()\` return its events once, with \`calendar\` set to its name ("<your name> (rpchat)"), so filter on that name when you only want their own plans.

\`\`\`ts
const events = await sdk.calendar.upcoming(3);
return events.map(e => ({ title: e.title, start: e.start, where: e.location ?? null }));
\`\`\``,
  methods: {
    upcoming: { description: 'List events in the next N hours.' },
    today: { description: "List today's events." },
    create: { description: 'Add an event to your own calendar.' },
    delete: { description: 'Remove an event from your own calendar.' },
    list: { description: 'List the events of your own calendar.' },
    feed: { description: 'Where the user subscribes to your calendar.' },
  },
};
