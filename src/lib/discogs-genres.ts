import taxonomyJson from "../../src-tauri/resources/style-analysis/genre-discogs400.json?raw";

type DiscogsTaxonomy = {
  classes?: unknown;
};

const taxonomy = JSON.parse(taxonomyJson) as DiscogsTaxonomy;

export const DISCOGS_GENRES: readonly string[] = Array.isArray(taxonomy.classes)
  ? taxonomy.classes.filter((label): label is string => typeof label === "string")
  : [];

if (DISCOGS_GENRES.length !== 400) {
  throw new Error(`Discogs-EffNet taxonomy must contain 400 classes; found ${DISCOGS_GENRES.length}`);
}
