"use strict";

const Y = require("yjs");

/** The preset colors of the old picker, current and as first committed. */
const oldPresets = {
  "#be524b": "red",
  "#447acb": "blue",
  "#4f9768": "green",
  "#865dbb": "purple",
  "#ba4a78": "pink",
  "#c19138": "yellow",
  "#cb7b37": "orange",
  "#9b9b9b": "gray",
  "#a27763": "orange"
};

/** Maps a stored hex color to the closest upstream color name. */
function toPreset(color) {
  const hex = color.toLowerCase();
  if (oldPresets[hex]) {
    return oldPresets[hex];
  }
  return "gray";
}

/** Converts textColor marks in ProseMirror JSON, in place. */
function migrateContent(node) {
  let changed = false;

  if (node.marks?.some((mark) => mark.type === "textColor")) {
    node.marks = node.marks.flatMap((mark) => {
      if (mark.type !== "textColor") {
        return [mark];
      }
      const color = mark.attrs?.color;
      return color
        ? [{ type: "text_color", attrs: { color: toPreset(color) } }]
        : [];
    });
    changed = true;
  }

  for (const child of node.content ?? []) {
    changed = migrateContent(child) || changed;
  }
  return changed;
}

/** Converts textColor formatting in a collaborative document, in place. */
function migrateYNode(node) {
  let changed = false;

  if (node instanceof Y.XmlText) {
    let index = 0;
    for (const op of node.toDelta()) {
      const length = typeof op.insert === "string" ? op.insert.length : 1;
      const mark = op.attributes?.textColor;
      if (mark) {
        node.format(index, length, {
          textColor: null,
          text_color: mark.color ? { color: toPreset(mark.color) } : null,
        });
        changed = true;
      }
      index += length;
    }
    return changed;
  }

  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement || child instanceof Y.XmlText) {
      changed = migrateYNode(child) || changed;
    }
  }
  return changed;
}

/** Removes the color spans that the old version wrote into Markdown. */
function migrateText(text) {
  return text.replace(
    /<span style="color: (?:#[0-9a-fA-F]{3,8}|null)">([\s\S]*?)<\/span>/g,
    "$1"
  );
}

/** Migrates every row of a table, a batch at a time. */
async function migrateTable(sequelize, transaction, table, hasState) {
  const columns = hasState ? ', state, "stateGeneration"' : "";
  let lastId = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    const [rows] = await sequelize.query(
      `SELECT id, content, text${columns} FROM ${table} WHERE id > $1 ORDER BY id LIMIT 100`,
      { bind: [lastId], transaction }
    );
    if (!rows.length) {
      return;
    }

    for (const row of rows) {
      const updates = {};

      if (row.content && migrateContent(row.content)) {
        updates.content = JSON.stringify(row.content);
      }

      if (row.text) {
        const text = migrateText(row.text);
        if (text !== row.text) {
          updates.text = text;
        }
      }

      if (row.state) {
        const ydoc = new Y.Doc();
        Y.applyUpdate(ydoc, row.state);
        if (migrateYNode(ydoc.getXmlFragment("default"))) {
          updates.state = Buffer.from(Y.encodeStateAsUpdate(ydoc));
          // Makes browsers discard their cached copy of the old state.
          updates.stateGeneration = row.stateGeneration + 1;
        }
      }

      const names = Object.keys(updates);
      if (names.length) {
        const assignments = names.map((name, i) => `"${name}" = $${i + 2}`);
        await sequelize.query(
          `UPDATE ${table} SET ${assignments.join(", ")} WHERE id = $1`,
          { bind: [row.id, ...Object.values(updates)], transaction }
        );
      }
    }

    lastId = rows[rows.length - 1].id;
  }
}

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up({ sequelize }) {
    // All or nothing, so that a failure leaves the data as it was.
    await sequelize.transaction(async (transaction) => {
      // Templates are stored in the documents table.
      await migrateTable(sequelize, transaction, "documents", true);
      await migrateTable(sequelize, transaction, "revisions", false);
    });
  },

  // The old colors cannot be recovered, restore a backup instead.
  async down() {},
};