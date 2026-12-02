/** Convert local form dates only at the UI boundary; API plans always use UTC. */
export function localDateValue(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
}
export const categoryNames: Record<string, string> = {
  MUSIC: "Music",
  GAMES: "Games",
  OUTDOOR: "Outdoors",
  SPORT: "Sports",
  ART: "Arts & culture",
};
export function activityImage(category: string) {
  return category === "Outdoors"
    ? "/images/photo-1682373440063-43e7260256be.jpg"
    : category === "Sports"
      ? "/images/photo-1564769662533-4f00a87b4056.jpg"
      : "/images/photo-1737562815369-78d3ee4d58aa.jpg";
}
export function statusLabel(status: string) {
  return status.toLowerCase().replaceAll("_", " ");
}
export function formText(data: FormData, key: string, fallback = "") {
  const value = data.get(key);
  return typeof value === "string" ? value : fallback;
}
