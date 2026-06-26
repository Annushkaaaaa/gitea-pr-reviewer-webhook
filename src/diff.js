const CONFIG_EXTENSIONS = new Set([
  ".json",
  ".yml",
  ".yaml",
  ".config",
  ".xml",
  ".props",
  ".targets",
  ".env",
]);

// Возвращает расширение файла в нижнем регистре, отдельно учитывая имя ".env".
export function extensionOf(path) {
  const fileName = path.split("/").pop() || path;
  if (fileName === ".env") return ".env";
  const index = fileName.lastIndexOf(".");
  return index >= 0 ? fileName.slice(index).toLowerCase() : "";
}

// Проверяет, что файл является C#-исходником.
export function isCsFile(path) {
  return extensionOf(path) === ".cs";
}

// Проверяет, что файл является проектным .csproj-файлом с зависимостями.
export function isCsprojFile(path) {
  return extensionOf(path) === ".csproj";
}

// Определяет конфигурационные и похожие на настройки файлы, исключая C#-код.
export function isConfigLikeFile(path) {
  const lower = path.toLowerCase();
  if (isCsFile(path)) return false;
  if (lower.split("/").pop() === "dockerfile") return true;
  if (lower.includes("config")) return true;
  return CONFIG_EXTENSIONS.has(extensionOf(path));
}

// Все, что не C# и не .csproj, считается no-code изменением для отдельного комментария.
export function isNonCodeFile(path) {
  return !isCsFile(path) && !isCsprojFile(path);
}

// Находит номер первой добавленной строки в unified diff, чтобы поставить inline-комментарий.
export function firstAddedLine(patch) {
  if (!patch) return null;

  let newLine = 0;
  for (const rawLine of patch.split("\n")) {
    // Заголовок hunk задает номер строки в новой версии файла.
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }

    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      return newLine || 1;
    }

    if (!rawLine.startsWith("-") || rawLine.startsWith("---")) {
      newLine += 1;
    }
  }

  return null;
}

// Возвращает все добавленные строки diff вместе с их номерами в новой версии файла.
export function addedLinesWithNumbers(patch) {
  const lines = [];
  if (!patch) return lines;

  let newLine = 0;
  for (const rawLine of patch.split("\n")) {
    // При переходе к новому hunk счетчик строк начинается с указанной новой позиции.
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }

    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      lines.push({ line: newLine || 1, text: rawLine.slice(1) });
      newLine += 1;
      continue;
    }

    if (!rawLine.startsWith("-") || rawLine.startsWith("---")) {
      newLine += 1;
    }
  }

  return lines;
}

// Быстрая проверка: содержит ли patch добавленную feature-версию пакета.
export function hasFeaturePackageVersionInPatch(patch) {
  return findFeaturePackageLines(patch).length > 0;
}

// Ищет добавленные строки diff, где версия пакета содержит "feature".
export function findFeaturePackageLines(patch) {
  return addedLinesWithNumbers(patch).filter(({ text }) => hasFeaturePackageVersionText(text));
}

// Ищет feature-версии пакетов в полном содержимом файла, а не только в patch.
export function findFeaturePackageLinesInContent(content) {
  if (!content) return [];

  return content.split("\n").flatMap((text, index) =>
    hasFeaturePackageVersionText(text) ? [{ line: index + 1, text }] : [],
  );
}

// Проверяет полное содержимое файла на наличие feature-версий пакетов.
export function hasFeaturePackageVersionInContent(content) {
  return findFeaturePackageLinesInContent(content).length > 0;
}

// Проверяет, что в содержимом есть разрешенная версия пакета: develop или стабильный semver.
export function hasAllowedPackageVersionInContent(content) {
  if (!content) return false;

  return content.split("\n").some((text) => {
    const lower = String(text || "").toLowerCase();
    if (!hasPackageVersionText(lower) || lower.includes("feature")) return false;
    return lower.includes("develop") || /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.test(lower);
  });
}

// Определяет строку с версией пакета, где значение явно относится к feature-ветке.
function hasFeaturePackageVersionText(text) {
  const lower = String(text || "").toLowerCase();
  if (!lower.includes("feature")) return false;

  return hasPackageVersionText(lower);
}

// Узнает строки, похожие на объявление версии пакета в XML/MSBuild-форматах.
function hasPackageVersionText(lower) {
  return (
    lower.includes("<version>") ||
    /\bversion[\w.-]*\s*=/.test(lower) ||
    /<packagereference\b/.test(lower) && /\bversion\s*=/.test(lower)
  );
}

// Проверяет patch на допустимое исправление: feature-версию заменили на develop или semver.
export function hasFeatureToAllowedPackageVersionChange(patch) {
  if (!patch) return false;

  // Сначала убеждаемся, что из файла действительно удаляли feature-версию.
  const removedFeatureVersion = patch
    .split("\n")
    .some((line) => line.startsWith("-") && !line.startsWith("---") && line.toLowerCase().includes("feature"));

  // Затем ищем добавленную допустимую версию пакета без слова feature.
  const addedAllowedVersion = addedLinesWithNumbers(patch).some(({ text }) => {
    const lower = text.toLowerCase();
    const hasPackageVersion =
      (lower.includes("packagereference") && lower.includes("version")) || lower.includes("<version>");

    if (!hasPackageVersion || lower.includes("feature")) return false;
    return lower.includes("develop") || /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.test(lower);
  });

  return removedFeatureVersion && addedAllowedVersion;
}
