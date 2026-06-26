// Собирает конфигурацию из переменных окружения и проверяет обязательные значения.
export function loadConfig(env = process.env) {
  const required = ["GITEA_BASE_URL", "GITEA_TOKEN"];
  const missing = required.filter((key) => !env[key]);

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  return {
    port: Number(env.PORT || 3000),
    webhookSecret: env.GITEA_WEBHOOK_SECRET || "",
    giteaBaseUrl: env.GITEA_BASE_URL.replace(/\/+$/, ""),
    giteaToken: env.GITEA_TOKEN,
    targetBranch: env.TARGET_BRANCH || "develop",
    botLogin: env.BOT_LOGIN || "",
    fallbackRequiredApprovals: Number(env.FALLBACK_REQUIRED_APPROVALS || 1),
    requestChangesMessage: env.REQUEST_CHANGES_MESSAGE || "В проекте найдены feature-версии пакетов",
    codeChangedAfterApprovalMessage:
      env.CODE_CHANGED_AFTER_APPROVAL_MESSAGE || "Найдены изменения в коде. Требуется повторная проверка",
    nonCodeComment:
      env.NON_CODE_COMMENT ||
      "Найдены изменения файлов конфигурации или других no-code файлов. Проверьте, ожидаемые ли это изменения",
    featurePackageComment:
      env.FEATURE_PACKAGE_COMMENT ||
      "В проекте найдены feature-версии пакетов",
    packageFixApprovalMessage:
      env.PACKAGE_FIX_APPROVAL_MESSAGE ||
      "Версии пакетов изменены на стабильные",
    autoApprovalMessage:
      env.AUTO_APPROVAL_MESSAGE ||
      "Блокирующих изменений не найдено",
  };
}
