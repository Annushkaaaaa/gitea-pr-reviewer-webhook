export class GiteaClient {
  // Сохраняет базовые параметры подключения к Gitea API.
  constructor({ baseUrl, token }) {
    this.baseUrl = baseUrl;
    this.token = token;
  }

  // Проверяет доступность Gitea и возвращает версию сервера.
  async getVersion() {
    return this.request("/version");
  }

  // Загружает правила защиты ветки, чтобы узнать требуемое число approvals.
  async getBranchProtection(owner, repo, branch) {
    return this.request(`/repos/${enc(owner)}/${enc(repo)}/branch_protections/${enc(branch)}`);
  }

  // Возвращает все файлы, измененные в pull request, проходя пагинацию API.
  async getPullFiles(owner, repo, index) {
    return this.paginate(`/repos/${enc(owner)}/${enc(repo)}/pulls/${index}/files`);
  }

  // Возвращает все ревью pull request, чтобы восстановить актуальное состояние approvals.
  async getPullReviews(owner, repo, index) {
    return this.paginate(`/repos/${enc(owner)}/${enc(repo)}/pulls/${index}/reviews`);
  }

  // Возвращает коммиты pull request; используется как fallback для анализа изменений.
  async getPullCommits(owner, repo, index) {
    return this.paginate(`/repos/${enc(owner)}/${enc(repo)}/pulls/${index}/commits`);
  }

  // Загружает детали конкретного коммита вместе со списком измененных файлов.
  async getCommit(owner, repo, sha) {
    return this.request(`/repos/${enc(owner)}/${enc(repo)}/git/commits/${enc(sha)}`);
  }

  // Сравнивает две ревизии и возвращает diff-информацию по изменениям между ними.
  async compareCommits(owner, repo, before, after) {
    return this.request(`/repos/${enc(owner)}/${enc(repo)}/compare/${enc(`${before}...${after}`)}`);
  }

  // Читает сырой текст файла на указанной ревизии; нужен, когда Gitea не отдает patch.
  async getRawFile(owner, repo, filePath, ref) {
    const suffix = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    return this.requestText(`/repos/${enc(owner)}/${enc(repo)}/raw/${filePath.split("/").map(enc).join("/")}${suffix}`);
  }

  // Создает ревью PR и, если Gitea оставил его pending, сразу отправляет финальное событие.
  async createPullReview(owner, repo, index, { event, body, comments = [] }) {
    const review = await this.request(`/repos/${enc(owner)}/${enc(repo)}/pulls/${index}/reviews`, {
      method: "POST",
      body: {
        event,
        body,
        comments,
      },
    });

    if (String(review?.state || "").toUpperCase() === "PENDING" && review?.id) {
      return this.submitPullReview(owner, repo, index, review.id, { event, body });
    }

    return review;
  }

  // Отправляет уже созданное pending-ревью с нужным статусом.
  async submitPullReview(owner, repo, index, reviewId, { event, body }) {
    return this.request(`/repos/${enc(owner)}/${enc(repo)}/pulls/${index}/reviews/${reviewId}`, {
      method: "POST",
      body: { event, body },
    });
  }

  // Публикует обычный issue-комментарий, если полноценное PR review создать нельзя.
  async createPullComment(owner, repo, index, body) {
    return this.request(`/repos/${enc(owner)}/${enc(repo)}/issues/${index}/comments`, {
      method: "POST",
      body: { body },
    });
  }

  // Обходит страницы Gitea API до первой пустой или неполной страницы.
  async paginate(path) {
    const result = [];
    for (let page = 1; ; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const chunk = await this.request(`${path}${separator}page=${page}&limit=50`);
      if (!Array.isArray(chunk) || chunk.length === 0) break;
      result.push(...chunk);
      if (chunk.length < 50) break;
    }
    return result;
  }

  // Выполняет GET-запрос и возвращает тело как текст без JSON-парсинга.
  async requestText(path) {
    const response = await fetch(`${this.baseUrl}/api/v1${path}`, {
      headers: {
        Accept: "text/plain",
        Authorization: `token ${this.token}`,
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Gitea API GET ${path} failed: ${response.status} ${text}`);
    }

    return response.text();
  }

  // Базовый JSON-запрос к Gitea API с единым оформлением ошибок.
  async request(path, { method = "GET", body } = {}) {
    const response = await fetch(`${this.baseUrl}/api/v1${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `token ${this.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Gitea API ${method} ${path} failed: ${response.status} ${text}`);
    }

    if (response.status === 204) return null;
    return response.json();
  }
}

// Кодирует сегмент URL, чтобы имена владельцев, репозиториев и веток не ломали путь.
function enc(value) {
  return encodeURIComponent(value);
}
