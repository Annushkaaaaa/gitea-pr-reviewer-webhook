import {
  findFeaturePackageLines,
  findFeaturePackageLinesInContent,
  firstAddedLine,
  hasAllowedPackageVersionInContent,
  hasFeatureToAllowedPackageVersionChange,
  hasFeaturePackageVersionInContent,
  isConfigLikeFile,
  isCsFile,
  isCsprojFile,
  isNonCodeFile,
} from "./diff.js";

// Главный сценарий ревью: валидирует событие, анализирует изменения и публикует решение в Gitea.
export async function reviewPullRequest({ gitea, config, payload, logger = console }) {
  const pr = payload.pull_request;
  const repository = payload.repository;

  if (!pr || !repository) {
    return { skipped: true, reason: "payload is not a pull request event" };
  }

  if (isAutomationReviewPayload(payload, config)) {
    return { skipped: true, reason: "automation review event" };
  }

  const targetBranch = pr.base?.ref || pr.base_branch;
  if (targetBranch !== config.targetBranch) {
    return { skipped: true, reason: `target branch is ${targetBranch}, not ${config.targetBranch}` };
  }

  const owner = repository.owner?.login || repository.owner?.username || repository.owner?.name;
  const repo = repository.name;
  const index = pr.number || pr.index;

  if (!owner || !repo || !index) {
    throw new Error("Cannot resolve repository owner, repository name or pull request index from payload");
  }

  const files = await gitea.getPullFiles(owner, repo, index);
  logger.info(`PR #${index}: loaded ${files.length} pull files`);

  const requiredApprovals = await getRequiredApprovals(gitea, owner, repo, config.targetBranch, config);
  const approvalState = await analyzeApprovals(gitea, owner, repo, index, requiredApprovals, config);

  // Пока обязательных approvals нет, проверяем весь diff PR. Когда кворум уже есть,
  // важны только изменения после контрольной точки этого approval-кворума.
  const headRef = payload.after || pr.head?.sha || pr.head?.ref;
  const decision = approvalState.hasRequiredApprovals
    ? await decideAfterApprovalCheckpoint(gitea, owner, repo, index, approvalState, payload, config, logger)
    : await decideBeforeApprovalCheckpoint(gitea, owner, repo, files, headRef, config, logger);

  if (decision.comments.length === 0 && decision.event === "COMMENT") {
    logger.info(`PR #${index}: nothing to comment`);
    return { skipped: false, reviewed: false, reason: "no matching changes" };
  }

  await submitReviewOrFallback(gitea, owner, repo, index, decision, logger);
  return {
    skipped: false,
    reviewed: true,
    event: decision.event,
    comments: decision.comments.length,
    requiredApprovals,
    hasRequiredApprovals: approvalState.hasRequiredApprovals,
    approvalCheckpoint: approvalState.approvedAt?.toISOString() || null,
    latestRequestChangesAt: approvalState.latestRequestChangesAt?.toISOString() || null,
  };
}

// При отсутствии кворума approvals проверяет весь PR и блокирует feature-версии пакетов.
async function decideBeforeApprovalCheckpoint(gitea, owner, repo, files, headRef, config, logger) {
  const analysis = await analyzeFilesWithCsprojContent(gitea, owner, repo, files, headRef, config, logger);

  if (analysis.hasFeaturePackageVersions) {
    return {
      event: "REQUEST_CHANGES",
      body: config.requestChangesMessage,
      comments: analysis.comments,
    };
  }

  return {
    event: "COMMENT",
    body: "Автоматическая проверка PR.",
    comments: analysis.comments,
  };
}

// После кворума approvals анализирует только новые изменения и выбирает approve/comment/request changes.
async function decideAfterApprovalCheckpoint(gitea, owner, repo, index, approvalState, payload, config, logger) {
  const postApprovalState = await analyzeChangesAfterApprovals(gitea, owner, repo, index, approvalState.approvedAt, {
    before: payload.before,
    after: payload.after,
    headRef: payload.after || payload.pull_request?.head?.sha || payload.pull_request?.head?.ref,
    config,
    logger,
  });

  if (postApprovalState.hasCodeChanges || postApprovalState.hasFeaturePackageVersions) {
    return {
      event: "REQUEST_CHANGES",
      body: postApprovalState.hasCodeChanges ? config.codeChangedAfterApprovalMessage : config.requestChangesMessage,
      comments: postApprovalState.comments,
    };
  }

  if (postApprovalState.hasOnlyAllowedPackageFixes) {
    return {
      event: "APPROVED",
      body: config.packageFixApprovalMessage,
      comments: postApprovalState.comments,
    };
  }

  if (postApprovalState.hasNoChanges) {
    // Approval-webhook приходит и на ревью, созданные этим сервисом. Если бот
    // уже auto-approved эту контрольную точку, повторно approve не отправляем.
    if (approvalState.hasAutomationApprovalAfterCheckpoint) {
      return {
        event: "COMMENT",
        body: "Автоматическая проверка PR.",
        comments: [],
      };
    }

    return {
      event: "APPROVED",
      body: config.autoApprovalMessage,
      comments: [],
    };
  }

  return {
    event: "COMMENT",
    body: "Автоматическая проверка PR.",
    comments: postApprovalState.comments,
  };
}

// Анализирует список файлов и дополнительно читает содержимое .csproj, если patch неполный.
async function analyzeFilesWithCsprojContent(gitea, owner, repo, files, headRef, config, logger) {
  const analysis = analyzeFiles(files, config);
  await addCsprojFeatureCommentsFromContent(gitea, owner, repo, files, headRef, analysis, config, logger);
  return analysis;
}

// Проверяет полный список файлов PR до кворума approvals.
export function analyzeFiles(files, config) {
  const comments = [];
  let hasFeaturePackageVersions = false;

  for (const file of files) {
    const path = file.filename || file.path;
    if (!path) continue;

    if (isNonCodeFile(path)) {
      // No-code изменения не блокируют PR сами по себе, но требуют видимого комментария.
      comments.push(nonCodeComment(path, file.patch, config));
    }

    if (isCsprojFile(path)) {
      const featureLines = findFeaturePackageLines(file.patch);
      if (featureLines.length > 0) {
        hasFeaturePackageVersions = true;
        for (const featureLine of featureLines) {
          comments.push({
            path,
            new_position: featureLine.line,
            body: config.featurePackageComment,
          });
        }
      }
    }
  }

  return { comments, hasFeaturePackageVersions };
}

// Читает branch protection; при ошибке использует fallback, чтобы webhook продолжал работать.
async function getRequiredApprovals(gitea, owner, repo, branch, config) {
  try {
    const protection = await gitea.getBranchProtection(owner, repo, branch);
    return Number(
      protection.required_approvals ||
        protection.requiredApprovals ||
        protection.approvals_whitelist_teams?.length ||
        config.fallbackRequiredApprovals,
    );
  } catch (error) {
    console.warn(`Cannot read branch protection for ${branch}: ${error.message}`);
    return config.fallbackRequiredApprovals;
  }
}

// Нормализует историю ревью и вычисляет актуальный approval-кворум после последнего request changes.
export async function analyzeApprovals(gitea, owner, repo, index, requiredApprovals, config = {}) {
  const reviews = await gitea.getPullReviews(owner, repo, index);
  const normalized = reviews
    .map((review) => ({
      user: review.user?.login || review.user?.username || review.reviewer?.login,
      submittedAt: new Date(review.submitted_at || review.created_at || review.updated_at || 0),
      state: normalizeReviewState(review.state || review.event),
      body: String(review.body || ""),
    }))
    .filter((review) => review.user && !Number.isNaN(review.submittedAt.getTime()))
    .sort((a, b) => a.submittedAt - b.submittedAt);

  const latestRequestChangesAt = normalized
    .filter((review) => review.state === "REQUEST_CHANGES")
    .reduce((latest, review) => (review.submittedAt > latest ? review.submittedAt : latest), new Date(0));

  // Request changes сбрасывает более ранние approvals. Обычные комментарии не сбрасывают:
  // они информационные и не должны ломать уже набранный валидный approval.
  const latestApprovalByUser = new Map();
  for (const review of normalized) {
    if (review.submittedAt <= latestRequestChangesAt || review.state !== "APPROVED") continue;

    const current = latestApprovalByUser.get(review.user);
    if (!current || review.submittedAt > current.submittedAt) {
      latestApprovalByUser.set(review.user, review);
    }
  }

  const approvals = [...latestApprovalByUser.values()].sort((a, b) => b.submittedAt - a.submittedAt);
  const hasAutomationApprovalAfterCheckpoint = Boolean(
    config.autoApprovalMessage &&
      normalized.some(
        (review) =>
          review.submittedAt > latestRequestChangesAt &&
          review.state === "APPROVED" &&
          review.body === config.autoApprovalMessage,
      ),
  );

  if (approvals.length < requiredApprovals) {
    return {
      hasRequiredApprovals: false,
      approvedAt: null,
      latestRequestChangesAt: latestRequestChangesAt.getTime() === 0 ? null : latestRequestChangesAt,
      hasAutomationApprovalAfterCheckpoint,
    };
  }

  const effectiveApprovals = approvals.slice(0, requiredApprovals);
  const approvedAt = new Date(Math.max(...effectiveApprovals.map((review) => review.submittedAt.getTime())));
  return {
    hasRequiredApprovals: true,
    approvedAt,
    latestRequestChangesAt: latestRequestChangesAt.getTime() === 0 ? null : latestRequestChangesAt,
    hasAutomationApprovalAfterCheckpoint,
  };
}

// Определяет, какие файлы изменились после approval-кворума, с несколькими fallback-стратегиями Gitea API.
async function analyzeChangesAfterApprovals(gitea, owner, repo, index, approvedAt, options = {}) {
  const { before, after, headRef, config = defaultCommentConfig(), logger = console } = options;

  if (before && after) {
    const comparedFiles = await getComparedFiles(gitea, owner, repo, before, after, logger);
    if (comparedFiles.length > 0) {
      logger.info(`PR #${index}: analyzing ${comparedFiles.length} files from sync compare ${before}...${after}`);
      return analyzeChangedFilesWithCsprojContent(gitea, owner, repo, comparedFiles, {
        beforeRef: before,
        headRef: headRef || after,
        config,
        logger,
      });
    }

    logger.warn(`PR #${index}: compare ${before}...${after} returned no files`);

    // gitea.com иногда не возвращает список файлов в compare-ответе. Детали коммита
    // все еще содержат измененные пути, а .csproj ниже проверяются через raw-содержимое.
    const detail = await gitea.getCommit(owner, repo, after);
    const commitFiles = normalizeFiles(detail.files || []);
    if (commitFiles.length > 0) {
      return analyzeChangedFilesWithCsprojContent(gitea, owner, repo, commitFiles, {
        beforeRef: before,
        headRef: headRef || after,
        config,
        logger,
      });
    }
  }

  const commits = await gitea.getPullCommits(owner, repo, index);
  const afterApproval = commits.filter((item) => commitDate(item) > approvedAt);
  const changedFiles = [];

  for (const commit of afterApproval) {
    const sha = commit.sha || commit.id;
    if (!sha) continue;

    const detail = await gitea.getCommit(owner, repo, sha);
    changedFiles.push(...normalizeFiles(detail.files || commit.files || []));
  }

  if (changedFiles.length > 0) {
    return analyzeChangedFilesWithCsprojContent(gitea, owner, repo, changedFiles, {
      beforeRef: before || null,
      headRef: headRef || after,
      config,
      logger,
    });
  }

  return {
    hasCodeChanges: false,
    hasFeaturePackageVersions: false,
    hasOnlyAllowedPackageFixes: false,
    hasNoChanges: true,
    comments: [],
  };
}

// Безопасно вызывает compare API и приводит разные формы ответа Gitea к массиву файлов.
async function getComparedFiles(gitea, owner, repo, before, after, logger) {
  try {
    const compare = await gitea.compareCommits(owner, repo, before, after);
    return Array.isArray(compare) ? compare : normalizeFiles(compare.files || compare.Files || []);
  } catch (error) {
    logger.warn(`Cannot compare ${before}...${after}: ${error.message}`);
    return [];
  }
}

// Анализирует измененные после approval файлы и дополняет patch-анализ чтением .csproj-содержимого.
async function analyzeChangedFilesWithCsprojContent(gitea, owner, repo, files, options) {
  const { beforeRef, headRef, config, logger } = options;
  const analysis = analyzeChangedFiles(files, config);
  await addCsprojFeatureCommentsFromContent(gitea, owner, repo, files, headRef, analysis, config, logger);
  await markAllowedCsprojFixesFromContent(gitea, owner, repo, files, beforeRef, headRef, analysis, logger);
  return analysis;
}

// Классифицирует изменения после approvals: код, feature-версии, разрешенные package fixes или прочее.
export function analyzeChangedFiles(files, config = defaultCommentConfig()) {
  const comments = [];
  let hasCodeChanges = false;
  let hasFeaturePackageVersions = false;
  let hasAllowedPackageFix = false;
  let hasOtherChanges = false;

  for (const file of normalizeFiles(files)) {
    const path = file.filename || file.path;
    if (!path) continue;

    if (isCsFile(path)) {
      // Любой C#-код после кворума approvals требует повторной ручной проверки.
      hasCodeChanges = true;
      comments.push({
        path,
        new_position: firstAddedLine(file.patch) || 1,
        body: config.codeChangedAfterApprovalMessage,
      });
      continue;
    }

    if (isCsprojFile(path)) {
      // .csproj проверяется отдельно: feature-версии блокируют, а исправление на develop/semver может auto-approve.
      const featureLines = findFeaturePackageLines(file.patch);
      if (featureLines.length > 0) {
        hasFeaturePackageVersions = true;
        for (const featureLine of featureLines) {
          comments.push({
            path,
            new_position: featureLine.line,
            body: config.featurePackageComment,
          });
        }
        continue;
      }

      if (hasFeatureToAllowedPackageVersionChange(file.patch)) {
        hasAllowedPackageFix = true;
        continue;
      }

      hasOtherChanges = true;
      continue;
    }

    if (isNonCodeFile(path)) {
      comments.push(nonCodeComment(path, file.patch, config));
      hasOtherChanges = true;
      continue;
    }

    hasOtherChanges = true;
  }

  return {
    hasCodeChanges,
    hasFeaturePackageVersions,
    hasOnlyAllowedPackageFixes: files.length > 0 && hasAllowedPackageFix && !hasCodeChanges && !hasFeaturePackageVersions && !hasOtherChanges,
    hasNoChanges: files.length === 0,
    hasOtherChanges,
    comments,
  };
}

// Читает актуальное содержимое .csproj, чтобы найти feature-версии, когда patch не содержит нужных строк.
async function addCsprojFeatureCommentsFromContent(gitea, owner, repo, files, headRef, analysis, config, logger = console) {
  if (!headRef) return;

  const paths = [...new Set(normalizeFiles(files).map((file) => file.filename || file.path).filter(isCsprojFile))];
  const alreadyCommented = new Set(
    analysis.comments
      .filter((comment) => isCsprojFile(comment.path) && comment.body === config.featurePackageComment)
      .map((comment) => comment.path),
  );

  for (const path of paths) {
    if (alreadyCommented.has(path)) continue;

    try {
      // Inline patch для .csproj часто отсутствует, поэтому читаем текущее
      // содержимое файла и ставим комментарий прямо на строку с feature-версией.
      const content = await gitea.getRawFile(owner, repo, path, headRef);
      const featureLines = findFeaturePackageLinesInContent(content);
      if (featureLines.length === 0) continue;

      analysis.hasFeaturePackageVersions = true;
      for (const featureLine of featureLines) {
        analysis.comments.push({
          path,
          new_position: featureLine.line,
          body: config.featurePackageComment,
        });
      }
    } catch (error) {
      logger.warn(`Cannot inspect current csproj content for ${path} at ${headRef}: ${error.message}`);
    }
  }
}

// Подтверждает, что все изменения .csproj являются только заменой feature-версий на разрешенные.
async function markAllowedCsprojFixesFromContent(gitea, owner, repo, files, beforeRef, headRef, analysis, logger = console) {
  if (!beforeRef || !headRef || analysis.hasCodeChanges || analysis.hasFeaturePackageVersions) return;

  const changed = normalizeFiles(files);
  if (changed.length === 0 || !changed.every((file) => isCsprojFile(file.filename || file.path))) return;

  let hasAllowedFix = false;
  for (const file of changed) {
    const path = file.filename || file.path;
    try {
      // Переход feature -> develop/stable разрешен только когда каждый измененный
      // .csproj действительно удаляет feature-версии и оставляет разрешенную версию.
      const [beforeContent, afterContent] = await Promise.all([
        gitea.getRawFile(owner, repo, path, beforeRef),
        gitea.getRawFile(owner, repo, path, headRef),
      ]);

      if (
        hasFeaturePackageVersionInContent(beforeContent) &&
        !hasFeaturePackageVersionInContent(afterContent) &&
        hasAllowedPackageVersionInContent(afterContent)
      ) {
        hasAllowedFix = true;
      } else {
        return;
      }
    } catch (error) {
      logger.warn(`Cannot compare csproj package content for ${path}: ${error.message}`);
      return;
    }
  }

  if (hasAllowedFix) {
    analysis.hasOtherChanges = false;
    analysis.hasOnlyAllowedPackageFixes = true;
  }
}

// Пытается создать полноценное PR review, а при ошибке публикует сводку обычным комментарием.
async function submitReviewOrFallback(gitea, owner, repo, index, review, logger) {
  try {
    await gitea.createPullReview(owner, repo, index, review);
  } catch (error) {
    logger.warn(`Cannot create PR review, falling back to issue comment: ${error.message}`);
    const summary = [
      review.body,
      "",
      ...review.comments.map((comment) => `- ${comment.path}:${comment.new_position} ${comment.body}`),
      "",
      `Review event requested: ${review.event}`,
    ].join("\n");
    await gitea.createPullComment(owner, repo, index, summary);
  }
}

// Формирует inline-комментарий для no-code файла и усиливает текст для конфигурационных файлов.
function nonCodeComment(path, patch, config) {
  return {
    path,
    new_position: firstAddedLine(patch) || 1,
    body: isConfigLikeFile(path)
      ? `${config.nonCodeComment}\n\nФайл похож на конфигурационный.`
      : config.nonCodeComment,
  };
}

// Приводит разные названия review-состояний Gitea к единому набору значений.
function normalizeReviewState(state) {
  const normalized = String(state || "").toUpperCase();
  if (["APPROVED", "APPROVE"].includes(normalized)) return "APPROVED";
  if (["REQUEST_CHANGES", "REQUEST_CHANGE", "REJECTED", "REJECT", "CHANGES_REQUESTED"].includes(normalized)) {
    return "REQUEST_CHANGES";
  }
  return normalized;
}

// Проверяет, является ли входящее review-событие результатом работы этого же webhook-сервиса.
function isAutomationReviewPayload(payload, config) {
  // Не реагируем на review-события, которые создал этот же сервис: так auto-approve
  // и comment reviews не запускают бесконечную цепочку новых ревью.
  const reviewState = normalizeReviewState(payload.review?.state || payload.review?.event);
  if (!["APPROVED", "REQUEST_CHANGES", "COMMENT"].includes(reviewState)) return false;

  const actor = payload.review?.user?.login || payload.review?.user?.username || payload.sender?.login || payload.sender?.username;
  if (config.botLogin && actor === config.botLogin) return true;

  const body = String(payload.review?.body || "");
  return [
    config.requestChangesMessage,
    config.codeChangedAfterApprovalMessage,
    config.packageFixApprovalMessage,
    config.autoApprovalMessage,
    "Автоматическая проверка PR.",
  ].includes(body);
}

// Минимальный набор текстов для тестов и прямых вызовов анализа без полной конфигурации.
function defaultCommentConfig() {
  return {
    nonCodeComment:
      "Найдены изменения файлов конфигурации или других no-code файлов. Проверьте, ожидаемые ли это изменения",
    featurePackageComment:
      "В проекте найдены feature-версии пакетов",
  };
}

// Защищает анализаторы от неожиданных null/undefined вместо массива файлов.
function normalizeFiles(files) {
  return Array.isArray(files) ? files : [];
}

// Достает дату коммита из разных форматов ответа Gitea.
function commitDate(commit) {
  const value =
    commit.created ||
    commit.created_at ||
    commit.commit?.committer?.date ||
    commit.commit?.author?.date ||
    commit.timestamp;
  return new Date(value || 0);
}
