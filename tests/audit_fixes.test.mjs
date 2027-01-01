/**
 * Regression tests for audit-found correctness and security bugs.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CulinaryKnowledgeGraph } from "../src/data/knowledgeGraph.js";
import { parseIngredientLine } from "../src/utils/ingredientParser.js";
import {
  formatCulinaryQuantity,
  formatTemperatureForSystem
} from "../src/utils/unitConverter.js";
import { calculateRecipeNutrition } from "../src/utils/nutritionCalculator.js";
import { buildCookingForEngineersMatrix } from "../src/recipes/processDiagram.js";
import {
  normalizeRecipeRecord,
  sanitizeRecipeSourceUrl
} from "../src/recipes/recipeEngine.js";
import {
  createDish,
  removeIngredientFromDish,
  overrideKeyInvolvesIngredient
} from "../src/dishes/dishManager.js";
import { CulinaryStorage } from "../src/storage/db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "../public/data");

const dataset = {
  sources: JSON.parse(fs.readFileSync(path.join(dataDir, "sources.json"), "utf8")),
  cuisines: JSON.parse(fs.readFileSync(path.join(dataDir, "cuisines.json"), "utf8")),
  ingredients: JSON.parse(fs.readFileSync(path.join(dataDir, "ingredients.json"), "utf8")),
  sauces: JSON.parse(fs.readFileSync(path.join(dataDir, "sauces.json"), "utf8")),
  sides: JSON.parse(fs.readFileSync(path.join(dataDir, "sides.json"), "utf8")),
  pairings: JSON.parse(fs.readFileSync(path.join(dataDir, "pairings.json"), "utf8")),
  recipes: JSON.parse(fs.readFileSync(path.join(dataDir, "recipes.json"), "utf8")),
  nutritionCache: JSON.parse(fs.readFileSync(path.join(dataDir, "nutrition_cache.json"), "utf8"))
};

const graph = new CulinaryKnowledgeGraph(dataset);

test("Nutrition per-serving values stay stable when recipe yield is scaled", () => {
  const recipe = dataset.recipes[0];
  const base = calculateRecipeNutrition(recipe, dataset.nutritionCache);
  const doubled = calculateRecipeNutrition(recipe, dataset.nutritionCache, {
    servings: recipe.servings * 2
  });
  assert.equal(base.servings, recipe.servings);
  assert.equal(doubled.servings, recipe.servings * 2);
  assert.equal(doubled.perServing.calories, base.perServing.calories);
  assert.equal(doubled.perServing.protein_g, base.perServing.protein_g);
});

test("formatCulinaryQuantity does not rewrite tiny positive amounts as 1", () => {
  assert.equal(formatCulinaryQuantity(0.04), "0.04");
  assert.equal(formatCulinaryQuantity(0.05), "0.05");
  assert.equal(formatCulinaryQuantity(0.5), "½");
  assert.equal(formatCulinaryQuantity(2), "2");
});

test("Temperature conversion handles 2-digit Fahrenheit and does not double-convert dual labels", () => {
  const metric = formatTemperatureForSystem("Hold at 90°F", "metric");
  assert.ok(metric.includes("30°C") || metric.includes("35°C"));
  const alreadyDual = "Bake at 200°C (392°F)";
  assert.equal(formatTemperatureForSystem(alreadyDual, "imperial"), alreadyDual);
  assert.equal(formatTemperatureForSystem(alreadyDual, "metric"), alreadyDual);
});

test("Parser accepts leading-decimal quantities", () => {
  const parsed = parseIngredientLine(".5 cup sugar", graph);
  assert.equal(parsed.quantity, 0.5);
  assert.equal(parsed.unit, "cup");
  assert.equal(parsed.name.toLowerCase().includes("sugar"), true);
});

test("Recipe import sanitizes javascript: source URLs and non-numeric quantities", () => {
  assert.equal(sanitizeRecipeSourceUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeRecipeSourceUrl("data:text/html,hi"), "");
  assert.equal(
    sanitizeRecipeSourceUrl("https://cooking.nytimes.com/recipes/example"),
    "https://cooking.nytimes.com/recipes/example"
  );

  const normalized = normalizeRecipeRecord({
    title: "Unsafe Import",
    sourceUrl: "javascript:alert(1)",
    servings: "nope",
    ingredients: [{ name: "flour", quantity: "abc", unit: "cup" }],
    steps: ["Mix."]
  });
  assert.equal(normalized.sourceUrl, "");
  assert.equal(normalized.servings, 4);
  assert.equal(normalized.ingredients[0].quantity, 1);
});

test("Removing an ingredient does not clear overrides for prefix-related ingredient IDs", () => {
  assert.equal(overrideKeyInvolvesIngredient("ing_garlic", "ing_garlic"), true);
  assert.equal(overrideKeyInvolvesIngredient("ing_garlic_black", "ing_garlic"), false);
  assert.equal(overrideKeyInvolvesIngredient("warn_pair_ing_garlic::ing_lemon_fresh", "ing_garlic"), true);
  assert.equal(overrideKeyInvolvesIngredient("warn_pair_ing_garlic_black::ing_lemon_fresh", "ing_garlic"), false);

  let dish = createDish({
    ingredients: [
      { ingredientId: "ing_garlic", role: "aromatic", preparation: "raw" },
      { ingredientId: "ing_garlic_black", role: "seasoning", preparation: "raw" }
    ],
    acceptedOverrides: {
      ing_garlic: true,
      ing_garlic_black: true,
      "warn_pair_ing_garlic::ing_cod_halibut": true,
      "warn_pair_ing_garlic_black::ing_cod_halibut": true
    }
  });
  dish = removeIngredientFromDish(dish, "ing_garlic");
  assert.equal(dish.acceptedOverrides.ing_garlic, undefined);
  assert.equal(dish.acceptedOverrides["warn_pair_ing_garlic::ing_cod_halibut"], undefined);
  assert.equal(dish.acceptedOverrides.ing_garlic_black, true);
  assert.equal(dish.acceptedOverrides["warn_pair_ing_garlic_black::ing_cod_halibut"], true);
});

test("Backup import honors string conflictMode values used by existing tests", async () => {
  const storage = new CulinaryStorage({ forceMemory: true });
  await storage.init();
  const original = createDish({ id: "dish_keep_me", name: "Original Library Dish" });
  await storage.saveDish(original);

  const replacement = createDish({ id: "dish_imported", name: "Imported Replacement Dish" });
  const payload = JSON.stringify({
    format: "culinary-intelligence-backup-v2",
    schemaVersion: 2,
    dishes: [replacement],
    menus: []
  });

  await storage.importBackupJson(payload, "replace");
  const after = await storage.getAllDishes();
  assert.equal(after.length, 1);
  assert.equal(after[0].name, "Imported Replacement Dish");
});

test("Override confirmation path closes autocomplete so the banner remains clickable", () => {
  // Guard the UI contract in source: selecting a pairing-concern result must close
  // autocomplete, and focusing search must not reopen it while a confirmation is pending.
  const appSrc = fs.readFileSync(path.resolve(__dirname, "../src/ui/app.js"), "utf8");
  assert.match(appSrc, /this\.state\.pendingOverrideCandidate[\s\S]*this\.state\.autocompleteOpen = false/);
  assert.match(appSrc, /if \(this\.state\.pendingOverrideCandidate\) return;/);
  assert.match(appSrc, /confirm-override-add/);
});

test("Cooking for Engineers rowspan does not swallow ingredients missing from a gapped step", () => {
  const recipeIds = [
    "rec_nyt2025_09_cottage_pie",
    "rec_nyt2025_11_chicken_florentine",
    "rec_nyt2025_29_microwave_sticky_toffee_pudding"
  ];

  for (const recipeId of recipeIds) {
    const recipe = dataset.recipes.find((r) => r.id === recipeId);
    assert.ok(recipe, `Missing fixture recipe ${recipeId}`);
    const matrix = buildCookingForEngineersMatrix(recipe, { nutritionCache: dataset.nutritionCache });

    recipe.steps.forEach((step, col) => {
      if (col === recipe.steps.length - 1) return;
      const stepIndices = new Set(step.ingredientIndices || []);
      if (stepIndices.size === 0) return;
      for (let row = 0; row < matrix.rowCount; row++) {
        const cell = matrix.grid[row][col];
        if (cell.type !== "action") continue;
        for (let offset = 0; offset < cell.rowspan; offset++) {
          const covered = matrix.orderedIngredients[row + offset];
          assert.equal(
            stepIndices.has(covered.originalIndex),
            true,
            `${recipeId} step ${col + 1} rowspan incorrectly includes ${covered.name}`
          );
        }
      }
    });
  }
});
