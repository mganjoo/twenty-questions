import { annualViews } from "../engine/wiki";

const CANDIDATES: Record<string, string[]> = {
  "real people": ["Albert Einstein", "Napoleon", "Marie Curie", "Nikola Tesla", "Ibn Battuta", "Hypatia", "Zheng He", "Mansa Musa", "Ada Lovelace", "Hildegard of Bingen"],
  "fictional characters": ["Sherlock Holmes", "Harry Potter (character)", "Pikachu", "Hercule Poirot", "Gollum", "Captain Nemo", "Fitzwilliam Darcy", "Ishmael (Moby-Dick)", "Baba Yaga"],
  animals: ["Tiger", "Lion", "Axolotl", "Platypus", "Okapi", "Aye-aye", "Pangolin", "Narwhal", "Shoebill", "Saola"],
  countries: ["Japan", "Brazil", "Iceland", "Bhutan", "Mongolia", "Eritrea", "Tuvalu", "Burkina Faso", "Suriname"],
  cities: ["Paris", "Tokyo", "Istanbul", "Timbuktu", "Samarkand", "Valparaíso", "Hobart", "Ulaanbaatar", "Luang Prabang"],
  "natural landmarks": ["Mount Everest", "Grand Canyon", "Nile", "Sahara", "Uluru", "Lake Baikal", "Salar de Uyuni", "Angel Falls", "Ha Long Bay", "Danakil Depression"],
  "buildings & monuments": ["Eiffel Tower", "Taj Mahal", "Colosseum", "Petra", "Hagia Sophia", "Angkor Wat", "Great Zimbabwe", "Chand Baori", "Borobudur"],
  "objects & inventions": ["Bicycle", "Telephone", "Telescope", "Typewriter", "Abacus", "Astrolabe", "Sextant", "Slide rule", "Theremin", "Antikythera mechanism"],
  "foods & dishes": ["Pizza", "Sushi", "Croissant", "Kimchi", "Baklava", "Haggis", "Injera", "Poutine", "Pierogi", "Khachapuri"],
  "creative works": ["Hamlet", "The Godfather", "Mona Lisa", "The Starry Night", "Don Quixote", "One Hundred Years of Solitude", "The Tale of Genji", "Boléro", "The Garden of Earthly Delights"],
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function views(title: string): Promise<number> {
  for (let i = 0; i < 4; i++) {
    try {
      return await annualViews(title, 2026);
    } catch (e) {
      if (i === 3) console.error(`  ${title}: ${(e as Error).message}`);
      await sleep(2000 * (i + 1));
    }
  }
  return -1;
}

for (const [category, titles] of Object.entries(CANDIDATES)) {
  const rows: Array<readonly [string, number]> = [];
  for (const t of titles) {
    rows.push([t, await views(t)]);
    await sleep(300);
  }
  console.log(`\n${category}`);
  for (const [t, v] of rows.sort((a, b) => b[1] - a[1])) console.log(`  ${v.toLocaleString().padStart(12)}  ${t}`);
}
