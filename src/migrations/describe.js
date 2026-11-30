/**
 * Renders a `DiffPlan` (from diffSchema) into human-readable lines,
 * prefixed so destructive/ambiguous items are impossible to miss when
 * reviewing before applying. This is the "dry-run" preview the
 * roadmap calls for - the plan itself is already inert data, this
 * just formats it for a human (or a future CLI) to review.
 *
 * @param {import('./diff.js').DiffPlan} plan
 * @returns {string[]}
 */
export function describePlan(plan) {
  const lines = [];

  for (const modelName of plan.createModels) {
    lines.push(`[safe]        create model "${modelName}"`);
  }

  for (const rename of plan.renameModels) {
    lines.push(
      `[safe]        rename table "${rename.fromTable}" -> "${rename.toTable}" (model "${rename.modelName}")`
    );
  }

  for (const drop of plan.dropModels) {
    lines.push(`[DESTRUCTIVE] drop model "${drop.modelName}" (table "${drop.tableName}") - all rows will be lost`);
  }

  if (plan.possibleModelRenames) {
    lines.push(
      `[ambiguous]   possible model rename: removed [${plan.possibleModelRenames.removed.join(", ")}], ` +
        `added [${plan.possibleModelRenames.added.join(", ")}] - pass \`modelRenames\` to resolve, ` +
        `otherwise these are treated as an unrelated drop + create`
    );
  }

  for (const [modelName, changes] of Object.entries(plan.fieldChanges)) {
    for (const fieldName of changes.addFields) {
      lines.push(`[safe]        ${modelName}: add field "${fieldName}"`);
    }
    for (const rename of changes.renameFields) {
      lines.push(
        `[safe]        ${modelName}: rename field "${rename.from}" -> "${rename.to}" ` +
          `(column "${rename.fromColumn}" -> "${rename.toColumn}")`
      );
    }
    for (const rename of changes.columnRenames) {
      lines.push(
        `[safe]        ${modelName}: rename column "${rename.fromColumn}" -> "${rename.toColumn}" ` +
          `(field "${rename.fieldName}" unchanged)`
      );
    }
    for (const drop of changes.dropFields) {
      lines.push(
        `[DESTRUCTIVE] ${modelName}: drop field "${drop.fieldName}" (column "${drop.columnName}") - data will be lost`
      );
    }
    for (const change of changes.optionChanges ?? []) {
      const { label, detail } = describeOptionChange(change);
      lines.push(`${label}${modelName}: field "${change.fieldName}" ${detail}`);
    }
    for (const c of changes.addConstraints ?? []) {
      const label = c.kind === "unique" ? "[check]       " : "[safe]        ";
      const note = c.kind === "unique" ? " - fails (and rolls back) if existing rows have duplicates" : "";
      lines.push(`${label}${modelName}: add ${c.kind} (${c.fields.join(", ")}) "${c.name}"${note}`);
    }
    for (const c of changes.dropConstraints ?? []) {
      lines.push(`[safe]        ${modelName}: drop ${c.kind} (${c.fields.join(", ")}) "${c.name}"`);
    }
    for (const change of changes.typeChanges) {
      lines.push(
        `[MANUAL]      ${modelName}: field "${change.fieldName}" type changed ${change.from} -> ${change.to} - ` +
          `not auto-migrated, resolve manually`
      );
    }
    if (changes.possibleFieldRenames) {
      lines.push(
        `[ambiguous]   ${modelName}: possible field rename: removed [${changes.possibleFieldRenames.removed.join(", ")}], ` +
          `added [${changes.possibleFieldRenames.added.join(", ")}] - pass \`fieldRenames\` to resolve, ` +
          `otherwise these are treated as an unrelated drop + add`
      );
    }
  }

  if (lines.length === 0) {
    lines.push("(no changes - registry matches the last synced state)");
  }

  return lines;
}

/**
 * One line per changed field (since 0.2.0). "[check]" means the database checks existing rows
 * against the new rule: the migration fails and rolls back, changing nothing, if some don't fit.
 */
function describeOptionChange({ changes, from, to }) {
  const parts = [];
  let check = false;
  for (const key of changes) {
    if (key === "required") {
      if (to.required) {
        const fill = to.default !== undefined && typeof to.default !== "function";
        parts.push(fill ? `now required (existing NULLs set to ${JSON.stringify(to.default)})` : "now required");
        check ||= !fill;
      } else parts.push("now optional");
    } else if (key === "unique") {
      parts.push(to.unique ? "now unique" : "no longer unique");
      check ||= Boolean(to.unique);
    } else if (key === "index") {
      parts.push(to.index ? "indexed" : "index dropped");
    } else if (key === "default") {
      parts.push(to.default === undefined || typeof to.default === "function" ? "default removed" : `default ${JSON.stringify(to.default)}`);
    } else if (key === "maxLength") {
      const [a, b] = [from.maxLength ?? 255, to.maxLength ?? 255];
      parts.push(`maxLength ${a} -> ${b}`);
      check ||= b < a;
    } else if (key === "values") {
      const removed = (from.values ?? []).filter((v) => !(to.values ?? []).includes(v));
      const added = (to.values ?? []).filter((v) => !(from.values ?? []).includes(v));
      if (added.length) parts.push(`allows ${added.map((v) => JSON.stringify(v)).join(", ")}`);
      if (removed.length) parts.push(`no longer allows ${removed.map((v) => JSON.stringify(v)).join(", ")}`);
      check ||= removed.length > 0;
    }
  }
  const note = check ? " - checked against existing rows; fails (and rolls back) if some don't fit" : "";
  return { label: check ? "[check]       " : "[safe]        ", detail: parts.join(", ") + note };
}
