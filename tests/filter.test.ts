// The filter's language, which every list shares.
import { expect, test } from "bun:test";
import { filterFields, filterItems, parseFilter, suggestFilters } from "../src/filter";
import type { Media } from "../src/types";

const album = (id: string, artist: string, year: number, genre: string, extra: Partial<Media> = {}): Media => ({ id, type: "library-albums", name: id, artist, album: "", duration: 0, releaseDate: `${year}-03-01`, genre, trackCount: 10, ...extra });
const albums = [
  album("Graduation", "Kanye West", 2007, "Hip-Hop/Rap"), album("DAMN.", "Kendrick Lamar", 2017, "Hip-Hop/Rap", { trackCount: 14 }), album("Blonde", "Frank Ocean", 2016, "R&B/Soul"),
  album("Night at the Opera", "Queen", 1975, "Rock"), album("Lemonade", "Beyoncé", 2016, "Pop"), album("After Hours", "The Weeknd", 2020, "R&B/Soul"), album("1989", "Taylor Swift", 2014, "Pop"), album("Year of the Knife", "Tally Hall", 2005, "Rock"),
];
const ids = (text: string, items = albums) => filterItems(items, text).map(item => item.id);

test("year 2017 shows that year, and -2020 behind it widens it to a range", () => {
  expect(ids("year 2017")).toEqual(["DAMN."]);
  expect(ids("year 2017-2020")).toEqual(["DAMN.", "After Hours"]);
  expect(ids("year 2017 - 2020")).toEqual(["DAMN.", "After Hours"]);
  // While the range is typed, the list never jumps to nothing.
  for (const half of ["year 2017-", "year 2017-2", "year 2017-202"]) expect(ids(half)).toEqual(["DAMN.", "After Hours"]);
});

test("years take decades, bounds, and a colon", () => {
  expect(ids("year 70s")).toEqual(["Night at the Opera"]);
  expect(ids("year >2016")).toEqual(["DAMN.", "After Hours"]);
  expect(ids("year <=2005")).toEqual(["Night at the Opera", "Year of the Knife"]);
  expect(ids("year:2016")).toEqual(["Blonde", "Lemonade"]);
  expect(parseFilter(">2018").conditions).toEqual([{ kind: "range", field: "year", from: 2019, to: 1e9 }]);
  expect(parseFilter("1980s 2015+").conditions).toEqual([{ kind: "range", field: "year", from: 1980, to: 1989 }, { kind: "range", field: "year", from: 2015, to: 1e9 }]);
});

test("fields join, take several words, and end where the next one starts", () => {
  expect(ids("genre hip-hop year 2010-2020")).toEqual(["DAMN."]);
  expect(ids("artist frank ocean")).toEqual(["Blonde"]);
  expect(ids("artist kanye west year 2007")).toEqual(["Graduation"]);
  expect(ids("songs >12")).toEqual(["DAMN."]);
});

test("plain words search every name, without case or accents", () => {
  expect(ids("beyonce")).toEqual(["Lemonade"]);
  expect(ids("KENDRICK")).toEqual(["DAMN."]);
  // A bare year is a release year or a name.
  expect(ids("1989")).toEqual(["1989"]);
  expect(ids("")).toHaveLength(albums.length);
  // A field's word in a name still finds the name.
  expect(ids("year of the knife")).toEqual(["Year of the Knife"]);
});

test("songs filter by length and favourites", () => {
  const song = (id: string, duration: number, loved = false): Media => ({ id, type: "library-songs", name: id, artist: "", album: "", duration, loved });
  const songs = [song("short", 100), song("three", 200, true), song("long", 600)];
  expect(ids("length <3:00", songs)).toEqual(["short"]);
  expect(ids("length 3", songs)).toEqual(["three"]);
  expect(ids("length 3-10", songs)).toEqual(["three", "long"]);
  expect(ids("favourites", songs)).toEqual(["three"]);
});

test("a named field suggests values the list really has, with their counts, and plain words suggest nothing", () => {
  for (const text of ["", "k", "fra", "frank ocean", "ye", "year", "2017", "year 2017", "year 2017 "]) expect(suggestFilters(albums, text), text).toEqual([]);
  expect(suggestFilters(albums, "year ").slice(0, 3).map(entry => [entry.label, entry.count])).toEqual([["2020", 1], ["2017", 1], ["2016", 2]]);
  expect(suggestFilters(albums, "genre r").map(entry => [entry.label, entry.count])).toEqual([["R&B/Soul", 2], ["Rock", 2], ["Hip-Hop/Rap", 2]]);
  // Values follow the conditions before them.
  expect(suggestFilters(albums, "year 2016 genre ").map(entry => entry.label).sort()).toEqual(["Pop", "R&B/Soul"]);
  // Every suggestion shows as many items as it says.
  for (const text of ["year ", "genre ", "artist ", "artist fra", "genre pop artist "]) for (const entry of suggestFilters(albums, text)) expect(filterItems(albums, entry.text).length, entry.text).toBe(entry.count);
});

test("the fields a filter names are known, also before their value", () => {
  expect(filterFields("year 2017 genre jazz")).toEqual(["year", "genre"]);
  expect(filterFields("2017-2020")).toEqual(["year"]);
  expect(filterFields("2017")).toEqual(["year"]);
  expect(filterFields("added")).toEqual(["added"]);
  expect(filterFields("a good year for")).toEqual([]);
});

test("a value in quotes ends its field, so the words behind it are looked up everywhere", () => {
  const songs = [["Nikes", "Frank Ocean", "Blonde"], ["Pyramids", "Frank Ocean", "channel ORANGE"], ["Blonde on Blonde", "Someone", "Other"]].map(([name, artist, on]) => album(name!, artist!, 2016, "", { type: "songs", album: on }));
  expect(ids('artist "Frank Ocean" blonde', songs)).toEqual(["Nikes"]);
  expect(ids('artist "Frank Ocean" album "channel ORANGE"', songs)).toEqual(["Pyramids"]);
  expect(ids("artist frank ocean", songs)).toEqual(["Nikes", "Pyramids"]);
});

test("the row of values stays closed for a word typed after a value in quotes", () => {
  const songs = ["Frank Ocean", "Frank Sinatra"].map((artist, at) => album(`Song ${at}`, artist, 2016, "", { type: "songs" }));
  expect(suggestFilters(songs, 'artist "Frank Oc').map(entry => entry.label)).toEqual(["Frank Ocean"]);
  for (const text of ['artist "Frank" oc', 'artist "Frank Ocean" mo', 'artist "Frank Ocean" ']) expect(suggestFilters(songs, text)).toEqual([]);
});
