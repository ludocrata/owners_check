import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly auth: string | undefined;
  readonly accept: string | undefined;
  readonly body: unknown;
}

export interface MockComment {
  id: number;
  body: string;
}

export interface MockCommitStatus {
  readonly sha: string;
  readonly state: string;
  readonly context: string;
  readonly description?: string;
  readonly target_url?: string;
}

export interface MockGitHubState {
  contentsByRef: Record<string, Record<string, string>>;
  contentStatus?: number;
  prFiles: Record<number, string[]>;
  prReviews: Record<number, Array<{ user?: { login?: string } | null; state: string }>>;
  prAuthors: Record<number, string>;
  prHeadShas: Record<number, string>;
  commitPrs: Record<string, number[]>;
  comments: Record<number, MockComment[]>;
  commentWriteStatus?: number;
  commitStatuses: MockCommitStatus[];
  commitStatusWriteStatus?: number;
  userPermissions: Record<string, { status: number; permission?: string }>;
  users: Record<string, { status: number; type?: string }>;
  teamRepoPermissions: Record<
    string,
    { status: number; permissions?: { push?: boolean; admin?: boolean; maintain?: boolean } }
  >;
  teamMembers: Record<string, { status: number; members?: string[] }>;
  pageSize?: number;
}

export interface MockGitHubServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  readonly state: MockGitHubState;
  close(): Promise<void>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    connection: 'close',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function paginate<T>(
  items: readonly T[],
  url: URL,
  baseUrl: string,
  defaultPageSize: number,
): { slice: T[]; linkHeader?: string } {
  const page = Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1;
  const perPage = Math.min(
    defaultPageSize,
    Number.parseInt(url.searchParams.get('per_page') ?? String(defaultPageSize), 10) ||
      defaultPageSize,
  );
  const start = (page - 1) * perPage;
  const slice = items.slice(start, start + perPage);
  const hasNext = start + perPage < items.length;
  if (!hasNext) {
    return { slice };
  }
  const nextUrl = new URL(url.pathname + url.search, baseUrl);
  nextUrl.searchParams.set('page', String(page + 1));
  return {
    slice,
    linkHeader: `<${nextUrl.toString()}>; rel="next"`,
  };
}

function encodeBase64WithNewlines(text: string): string {
  const raw = Buffer.from(text, 'utf8').toString('base64');
  return raw.replace(/(.{16})/g, '$1\n');
}

export async function startMockGitHubServer(
  initial: Partial<MockGitHubState> = {},
): Promise<MockGitHubServer> {
  const state: MockGitHubState = {
    contentsByRef: { ...(initial.contentsByRef ?? {}) },
    ...(initial.contentStatus !== undefined ? { contentStatus: initial.contentStatus } : {}),
    prFiles: { ...(initial.prFiles ?? {}) },
    prReviews: { ...(initial.prReviews ?? {}) },
    prAuthors: { ...(initial.prAuthors ?? {}) },
    prHeadShas: { ...(initial.prHeadShas ?? {}) },
    commitPrs: { ...(initial.commitPrs ?? {}) },
    comments: { ...(initial.comments ?? {}) },
    ...(initial.commentWriteStatus !== undefined
      ? { commentWriteStatus: initial.commentWriteStatus }
      : {}),
    commitStatuses: [...(initial.commitStatuses ?? [])],
    ...(initial.commitStatusWriteStatus !== undefined
      ? { commitStatusWriteStatus: initial.commitStatusWriteStatus }
      : {}),
    userPermissions: { ...(initial.userPermissions ?? {}) },
    users: { ...(initial.users ?? {}) },
    teamRepoPermissions: { ...(initial.teamRepoPermissions ?? {}) },
    teamMembers: { ...(initial.teamMembers ?? {}) },
    pageSize: initial.pageSize ?? 100,
  };

  const requests: RecordedRequest[] = [];
  let nextCommentId = 1000;
  let baseUrl = '';

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsedBody: unknown;
    if (rawBody.length > 0) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }

    const url = new URL(req.url ?? '/', baseUrl);
    const method = (req.method ?? 'GET').toUpperCase();
    requests.push({
      method,
      path: url.pathname + url.search,
      auth: req.headers.authorization,
      accept: req.headers.accept,
      body: parsedBody,
    });

    const pathname = url.pathname;
    const pageSize = state.pageSize ?? 100;

    // GET /repos/:owner/:repo/contents/:path?ref=:ref
    const contentMatch = /^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(pathname);
    if (method === 'GET' && contentMatch?.[1]) {
      if (state.contentStatus && state.contentStatus !== 200) {
        sendJson(res, state.contentStatus, { message: `HTTP ${state.contentStatus}` });
        return;
      }
      const filePath = decodeURIComponent(contentMatch[1]);
      const ref = url.searchParams.get('ref') ?? 'main';
      const content = state.contentsByRef[ref]?.[filePath];
      if (content === undefined) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      sendJson(res, 200, {
        type: 'file',
        encoding: 'base64',
        content: encodeBase64WithNewlines(content),
      });
      return;
    }

    // GET /repos/:owner/:repo/pulls/:num/files
    const prFilesMatch = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/.exec(pathname);
    if (method === 'GET' && prFilesMatch?.[1]) {
      const prNum = Number.parseInt(prFilesMatch[1], 10);
      const files = (state.prFiles[prNum] ?? []).map((filename) => ({ filename }));
      const { slice, linkHeader } = paginate(files, url, baseUrl, pageSize);
      sendJson(res, 200, slice, linkHeader ? { link: linkHeader } : {});
      return;
    }

    // GET /repos/:owner/:repo/pulls/:num/reviews
    const prReviewsMatch = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews$/.exec(pathname);
    if (method === 'GET' && prReviewsMatch?.[1]) {
      const prNum = Number.parseInt(prReviewsMatch[1], 10);
      const reviews = state.prReviews[prNum] ?? [];
      const { slice, linkHeader } = paginate(reviews, url, baseUrl, pageSize);
      sendJson(res, 200, slice, linkHeader ? { link: linkHeader } : {});
      return;
    }

    // GET /repos/:owner/:repo/pulls/:num
    const prGetMatch = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(pathname);
    if (method === 'GET' && prGetMatch?.[1]) {
      const prNum = Number.parseInt(prGetMatch[1], 10);
      const author = state.prAuthors[prNum];
      const headSha = state.prHeadShas[prNum];
      sendJson(res, 200, {
        number: prNum,
        user: author ? { login: author } : null,
        head: headSha ? { sha: headSha } : undefined,
      });
      return;
    }

    // GET /repos/:owner/:repo/commits/:sha/pulls
    const commitPrsMatch = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/pulls$/.exec(pathname);
    if (method === 'GET' && commitPrsMatch?.[1]) {
      const prs = (state.commitPrs[commitPrsMatch[1]] ?? []).map((number) => ({ number }));
      sendJson(res, 200, prs);
      return;
    }

    // GET /repos/:owner/:repo/issues/:num/comments
    const listCommentsMatch = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(pathname);
    if (method === 'GET' && listCommentsMatch?.[1]) {
      const prNum = Number.parseInt(listCommentsMatch[1], 10);
      const comments = state.comments[prNum] ?? [];
      const { slice, linkHeader } = paginate(comments, url, baseUrl, pageSize);
      sendJson(res, 200, slice, linkHeader ? { link: linkHeader } : {});
      return;
    }

    // POST /repos/:owner/:repo/issues/:num/comments
    if (method === 'POST' && listCommentsMatch?.[1]) {
      if (state.commentWriteStatus && state.commentWriteStatus >= 400) {
        sendJson(res, state.commentWriteStatus, { message: 'Resource not accessible' });
        return;
      }
      const prNum = Number.parseInt(listCommentsMatch[1], 10);
      const bodyText =
        typeof parsedBody === 'object' && parsedBody !== null && 'body' in parsedBody
          ? String((parsedBody as { body: unknown }).body)
          : '';
      const comment: MockComment = { id: nextCommentId++, body: bodyText };
      const existing = state.comments[prNum] ?? [];
      existing.push(comment);
      state.comments[prNum] = existing;
      sendJson(res, 201, comment);
      return;
    }

    // PATCH /repos/:owner/:repo/issues/comments/:id
    const patchCommentMatch = /^\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && patchCommentMatch?.[1]) {
      if (state.commentWriteStatus && state.commentWriteStatus >= 400) {
        sendJson(res, state.commentWriteStatus, { message: 'Resource not accessible' });
        return;
      }
      const commentId = Number.parseInt(patchCommentMatch[1], 10);
      const bodyText =
        typeof parsedBody === 'object' && parsedBody !== null && 'body' in parsedBody
          ? String((parsedBody as { body: unknown }).body)
          : '';
      for (const list of Object.values(state.comments)) {
        const found = list.find((c) => c.id === commentId);
        if (found) {
          found.body = bodyText;
          sendJson(res, 200, found);
          return;
        }
      }
      sendJson(res, 404, { message: 'Comment not found' });
      return;
    }

    // POST /repos/:owner/:repo/statuses/:sha
    const statusMatch = /^\/repos\/[^/]+\/[^/]+\/statuses\/([^/]+)$/.exec(pathname);
    if (method === 'POST' && statusMatch?.[1]) {
      if (state.commitStatusWriteStatus && state.commitStatusWriteStatus >= 400) {
        sendJson(res, state.commitStatusWriteStatus, { message: 'Resource not accessible' });
        return;
      }
      const bodyObj = (parsedBody ?? {}) as Record<string, unknown>;
      const record: MockCommitStatus = {
        sha: statusMatch[1],
        state: String(bodyObj.state ?? ''),
        context: String(bodyObj.context ?? ''),
        ...(typeof bodyObj.description === 'string' ? { description: bodyObj.description } : {}),
        ...(typeof bodyObj.target_url === 'string' ? { target_url: bodyObj.target_url } : {}),
      };
      state.commitStatuses.push(record);
      sendJson(res, 201, record);
      return;
    }

    // GET /repos/:owner/:repo/collaborators/:user/permission
    const collabMatch = /^\/repos\/[^/]+\/[^/]+\/collaborators\/([^/]+)\/permission$/.exec(
      pathname,
    );
    if (method === 'GET' && collabMatch?.[1]) {
      const username = decodeURIComponent(collabMatch[1]).toLowerCase();
      const entry = state.userPermissions[username];
      if (!entry) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      if (entry.status !== 200) {
        sendJson(res, entry.status, { message: `HTTP ${entry.status}` });
        return;
      }
      sendJson(res, 200, { permission: entry.permission ?? 'none' });
      return;
    }

    // GET /users/:login
    const userMatch = /^\/users\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && userMatch?.[1]) {
      const login = decodeURIComponent(userMatch[1]).toLowerCase();
      const entry = state.users[login];
      if (!entry) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      if (entry.status !== 200) {
        sendJson(res, entry.status, { message: `HTTP ${entry.status}` });
        return;
      }
      sendJson(res, 200, { login, type: entry.type ?? 'User' });
      return;
    }

    // GET /orgs/:org/teams/:slug/repos/:owner/:repo
    const teamRepoMatch = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/repos\/[^/]+\/[^/]+$/.exec(pathname);
    if (method === 'GET' && teamRepoMatch?.[1] && teamRepoMatch[2]) {
      const key = `${teamRepoMatch[1]}/${teamRepoMatch[2]}`.toLowerCase();
      const entry = state.teamRepoPermissions[key];
      if (!entry) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      if (entry.status !== 200) {
        sendJson(res, entry.status, { message: `HTTP ${entry.status}` });
        return;
      }
      sendJson(res, 200, { permissions: entry.permissions });
      return;
    }

    // GET /orgs/:org/teams/:slug/members
    const teamMembersMatch = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/members$/.exec(pathname);
    if (method === 'GET' && teamMembersMatch?.[1] && teamMembersMatch[2]) {
      const key = `${teamMembersMatch[1]}/${teamMembersMatch[2]}`.toLowerCase();
      const entry = state.teamMembers[key];
      if (!entry) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      if (entry.status !== 200) {
        sendJson(res, entry.status, { message: `HTTP ${entry.status}` });
        return;
      }
      const members = (entry.members ?? []).map((login) => ({ login }));
      const { slice, linkHeader } = paginate(members, url, baseUrl, pageSize);
      sendJson(res, 200, slice, linkHeader ? { link: linkHeader } : {});
      return;
    }

    sendJson(res, 404, { message: `Unhandled mock route: ${method} ${pathname}` });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    requests,
    state,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
