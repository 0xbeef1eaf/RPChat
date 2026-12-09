import type { CapabilityModuleSpec } from '@rp/shared';

export const calendarModule: CapabilityModuleSpec = {
  id: 'calendar',
  version: '1.2.0',
  title: 'Calendar',
  summary: "Read the user's upcoming calendar events (from the calendars they configured), keep a calendar of your own they can subscribe to, and show it with a week grid on their phone.",
  permission: 'pack',
  apiTypeName: 'CalendarApi',
  typings: `/**
 * The calendars the user configured in Settings (ICS files or URLs), read-only, plus a calendar of
 * your own that you write to (create/delete/list) and the user subscribes to (feed).
 * Empty results usually mean no calendar is configured, not a free day.
 */
interface CalendarAnswer {
  /** 1-48 letters, digits or _.:- */
  id: string;
  /** At most 32 characters. */
  label: string;
}

interface OwnCalendarEventInput {
  title: string;
  start: string | number;
  end?: string | number;
  allDay?: boolean;
  description?: string;
  /** Kept for you only: never in the feed, on the phone or anywhere else. list() still returns it. */
  hidden?: boolean;
  /** What the feed and the phone's own calendar show instead of the title (and then no description). The phone's Calendar screen, behind the app lock, shows the real title. */
  discreetTitle?: string;
  /** Up to 4 buttons the phone shows on the event ("Done", "Delayed"); a tap raises 'calendar-answer'. */
  answers?: CalendarAnswer[];
}

interface WeekBlock {
  /** Optional; default "<day>-<start>". */
  id?: string;
  /** 0 Sunday … 6 Saturday. */
  day: number;
  start: string;
  end: string;
  /** Your own id for what the user is doing then ("work-away", "asleep"). */
  situation: string;
  /** What the phone shows; default the situation. */
  label?: string;
  /** "#rrggbb" */
  color?: string;
}

interface WeekOverride {
  id: string;
  from: string | number;
  until: string | number;
  situation: string;
  note?: string;
  label?: string;
  color?: string;
}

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
   * opts.device: "phone" (or a device id or name) also copies it to that phone's own calendar, if the user allows it
   * there. An offline phone gets it when it next connects.
   * @returns The event id, for update() and delete(); with opts.device, the device's name and whether it is online.
   * @example const { id } = await sdk.calendar.create({ title: "Takeover Tuesday", start: "2026-12-08", allDay: true });
   * @example await sdk.calendar.create({ title: "Bedtime", start: "2026-12-06T22:30:00+01:00", end: "2026-12-06T23:00:00+01:00", description: "Lights off." });
   */
  create(event: OwnCalendarEventInput, opts?: { device?: string }): Promise<{ id: string; device?: string; online?: boolean }>;
  /**
   * Change one of your events. Only the fields you pass change; null clears an optional one (end, description,
   * discreetTitle, answers). opts.device: "phone" (or a device id or name) to copy it to that phone's own calendar,
   * null or "desktop" to stop. Throws NOT_FOUND for an unknown id.
   * @example await sdk.calendar.update(id, { start: "2026-12-06T23:00:00+01:00", end: null });
   * @example await sdk.calendar.update(id, { hidden: true });
   */
  update(id: string, patch: Partial<{ [K in keyof OwnCalendarEventInput]: OwnCalendarEventInput[K] | null }>, opts?: { device?: string | null }): Promise<{ id: string; updated: true; device?: string; online?: boolean }>;
  /** Remove one of your events. deleted is false when there was no such event. */
  delete(id: string): Promise<{ deleted: boolean }>;
  /** Your own events, hidden ones included, soonest first (calendar is your calendar's name). */
  list(): Promise<CalendarEvent[]>;
  /**
   * The user's regular week and one-off changes, for the Calendar screen of their phone (the rpchat companion app).
   * Send it again whenever your data changes, and after you apply a 'calendar-edit'. It replaces the last one.
   * blocks: day 0 is Sunday; start/end are local "HH:MM", end after start ("24:00" ends the day; split a block that
   * runs past midnight). A block's id defaults to "<day>-<start>" ("1-09:00"); 'calendar-edit' names blocks by it.
   * overrides: one-off changes from/until (ISO date-times), at most 31 days each.
   * situations: what the phone offers when the user adds a one-off change; default: the blocks' own situations.
   * Limits: 200 blocks, 100 overrides, 24 situations, 40 kB in all.
   * @example await sdk.calendar.setWeek({
   *   blocks: [{ day: 1, start: "09:00", end: "17:00", situation: "work-away", label: "Office", color: "#5b8def" }],
   *   overrides: [{ id: "dinner-12-06", from: "2026-12-06T18:00:00+01:00", until: "2026-12-06T23:00:00+01:00", situation: "home-not-alone", note: "Parents visit" }],
   * });
   */
  setWeek(week: { blocks: WeekBlock[]; overrides?: WeekOverride[]; situations?: Array<{ id: string; label?: string; color?: string }> }): Promise<{ blocks: number; overrides: number }>;
  /** The week from your last setWeek (block ids filled in), or null. */
  week(): Promise<{ blocks: Array<WeekBlock & { id: string; label: string }>; overrides: WeekOverride[]; situations: Array<{ id: string; label: string; color?: string }>; updatedAt: string } | null>;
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
- Your own calendar: \`create({ title, start, end?, allDay?, description? })\` returns \`{ id }\`; \`update(id, patch)\`, \`delete(id)\` and \`list()\` manage it. The user has to subscribe once: tell them where with \`feed()\`. If they also add it under Calendar sources, \`upcoming()\` and \`today()\` return its events once, with \`calendar\` set to its name ("<your name> (rpchat)"), so filter on that name when you only want their own plans.

- Discretion: \`hidden: true\` keeps an event for you alone (a surprise, a secret end time). \`discreetTitle\` ("Errand", "Delivery") is what the feed and the phone's own calendar show; the description is then left out there too.
- On the phone (the rpchat companion app) and in the desktop calendar panel, the user sees your events (not hidden ones) and the week grid from \`setWeek\`. Give events \`answers\` to make them answerable: a tap raises \`calendar-answer\` \`{ eventId, id, label, title }\`. If the user deletes one of your own events on the phone or desktop, you get \`calendar-deleted\` \`{ characterRef, eventId, title, by: 'phone' | 'desktop', device? }\`.
- The week is yours: the host only shows it. When the user drags a block or adds "someone's home tonight" on the phone, you get \`calendar-edit\` \`{ kind, id?, change, by, device }\`. Apply it to your own data (your situation rules, \`situationAt\`) and call \`setWeek\` again; until then the phone shows the edit as pending.
- \`{ device: "phone" }\` on create or update also puts the event in a separate calendar named after you in the phone's own calendar app, so reminders come with their normal alerts. The user has to allow it in the app.

\`\`\`ts
const events = await sdk.calendar.upcoming(3);
return events.map(e => ({ title: e.title, start: e.start, where: e.location ?? null }));
\`\`\``,
  methods: {
    upcoming: { description: 'List events in the next N hours.' },
    today: { description: "List today's events." },
    create: { description: 'Add an event to your own calendar.' },
    update: { description: 'Change an event of your own calendar.' },
    delete: { description: 'Remove an event from your own calendar.' },
    list: { description: 'List the events of your own calendar.' },
    feed: { description: 'Where the user subscribes to your calendar.' },
    setWeek: { description: "Set the week grid the user's phone shows." },
    week: { description: 'The week grid from your last setWeek.' },
  },
};
