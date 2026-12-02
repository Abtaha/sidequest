import { describe, it, expect } from "vitest";
import { localDateValue, formText } from "../src/lib/sidequest-data";
import {
  upcomingWeeklyWindows,
  weeklyPresets,
  weeklyChatChange,
} from "../src/lib/weekly-availability";
describe("form data boundaries", () => {
  it("expands weekly presets in Korea time across successive weeks", () => {
    const now = new Date("2026-11-17T03:00:00.000Z");
    const schedule = weeklyPresets(["Weekday afternoons", "Weekday evenings"]);
    const windows = upcomingWeeklyWindows(schedule, now);
    expect(windows[0]).toEqual({
      start: "2026-11-17T03:00:00.000Z",
      end: "2026-11-17T13:00:00.000Z",
    });
    expect(windows.map(({ start }) => start)).toContain(
      "2026-12-07T03:00:00.000Z",
    );
    expect(windows.map(({ start }) => start)).not.toContain(
      "2026-11-21T03:00:00.000Z",
    );
    expect(schedule).toHaveLength(10);
  });
  it("keeps one-off times and questions out of the weekly schedule", () => {
    expect(
      weeklyChatChange("I'm free this Friday from 2 to 6 pm."),
    ).toBeUndefined();
    expect(weeklyChatChange("Am I free every Friday?")).toBeUndefined();
    expect(weeklyChatChange("I'm busy every Friday.")).toEqual({
      days: [5],
      windows: [],
    });
  });
  it("round-trips local datetime fields and rejects file form fields as text", () => {
    const date = new Date(2026, 10, 21, 18, 0);
    expect(+new Date(localDateValue(date))).toBe(+date);
    const data = new FormData();
    data.set("name", "Synthetic user");
    data.set("file", new Blob(["data"]), "file.txt");
    expect(formText(data, "name")).toBe("Synthetic user");
    expect(formText(data, "file", "fallback")).toBe("fallback");
  });
});
