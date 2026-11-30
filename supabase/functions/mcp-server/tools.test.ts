import { describe, expect, it, vi } from 'vitest';
import { FEEDBACK_COLUMNS, MAX_ATTACHMENT_BYTES, addAttachment, addComment, createFeedback, createRelease, getFeedback, getVersionPlan, decodeImage, listApps, listFeedback, resolveFeedbackRef, resolveTargetPlatforms, setVersion, updateStatus } from './tools';

type QueryResult = { data: unknown; error: Error | null };

// Chainable mock: every builder method returns the builder; the builder is
// awaitable and resolves to `result`. Mirrors the postgrest-js API shape.
function createBuilder(result: QueryResult) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const builder: any = {
    calls: [] as Array<[string, unknown[]]>,
    then(resolve: (value: QueryResult) => unknown) {
      return Promise.resolve(result).then(resolve);
    },
  };
  for (const method of ['select', 'eq', 'is', 'or', 'order', 'maybeSingle', 'update', 'insert', 'upsert', 'delete', 'not']) {
    builder[method] = vi.fn((...args: unknown[]) => {
      builder.calls.push([method, args]);
      return method === 'maybeSingle' ? Promise.resolve(result) : builder;
    });
  }
  return builder;
}

function createClient(tables: Record<string, ReturnType<typeof createBuilder>[]>) {
  const counters: Record<string, number> = {};
  return {
    from: vi.fn((table: string) => {
      const list = tables[table];
      if (!list) throw new Error(`Unexpected table ${table}`);
      const index = counters[table] ?? 0;
      counters[table] = index + 1;
      return list[Math.min(index, list.length - 1)];
    }),
  };
}

const APP = { id: 'app-1', name: 'My App', slug: 'my-app', item_key: 'MYAPP' };
const FEEDBACK_UUID = '6f1c2b9e-3a4d-4e5f-8a7b-1c2d3e4f5a6b';
// What resolveFeedbackRef reads: the feedback row (id, number, app_id) and the app's item_key.
const REF_ROW = { id: 'f-1', number: 7, app_id: 'app-1' };
const REF_APP = { id: 'app-1', item_key: 'MYAPP' };

function selectArgOf(builder: ReturnType<typeof createBuilder>): string {
  return String(builder.calls.find(([m]: [string, unknown[]]) => m === 'select')?.[1][0]);
}

function eqArgsOf(builder: ReturnType<typeof createBuilder>): unknown[][] {
  return builder.calls.filter(([m]: [string, unknown[]]) => m === 'eq').map(([, a]: [string, unknown[]]) => a);
}

describe('resolveFeedbackRef', () => {
  it('resolves a uuid by id and composes the key from the app', async () => {
    const feedbackBuilder = createBuilder({ data: { ...REF_ROW, id: FEEDBACK_UUID }, error: null });
    const appBuilder = createBuilder({ data: REF_APP, error: null });
    const client = createClient({ feedback: [feedbackBuilder], apps: [appBuilder] });

    const outcome = await resolveFeedbackRef(client, FEEDBACK_UUID);

    expect(outcome).toEqual({ ok: true, id: FEEDBACK_UUID, key: 'MYAPP-7' });
    expect(eqArgsOf(feedbackBuilder)).toContainEqual(['id', FEEDBACK_UUID]);
    expect(selectArgOf(feedbackBuilder)).toBe('id, number, app_id');
    expect(eqArgsOf(appBuilder)).toContainEqual(['id', 'app-1']);
    expect(selectArgOf(appBuilder)).toContain('item_key');
  });

  it('resolves a lowercase, padded key by app item_key and number', async () => {
    const appBuilder = createBuilder({ data: { id: 'app-9', item_key: 'INTAKE' }, error: null });
    const feedbackBuilder = createBuilder({ data: { id: 'f-42', number: 42, app_id: 'app-9' }, error: null });
    const client = createClient({ apps: [appBuilder], feedback: [feedbackBuilder] });

    const outcome = await resolveFeedbackRef(client, ' intake-42 ');

    expect(outcome).toEqual({ ok: true, id: 'f-42', key: 'INTAKE-42' });
    expect(eqArgsOf(appBuilder)).toContainEqual(['item_key', 'INTAKE']);
    expect(eqArgsOf(feedbackBuilder)).toContainEqual(['app_id', 'app-9']);
    expect(eqArgsOf(feedbackBuilder)).toContainEqual(['number', 42]);
  });

  it('returns the unknown-item error for a key whose app does not exist', async () => {
    const client = createClient({ apps: [createBuilder({ data: null, error: null })] });

    const outcome = await resolveFeedbackRef(client, 'NOPE-1');

    expect(outcome).toEqual({ ok: false, error: "No feedback item 'NOPE-1'. Use list_feedback to find valid keys." });
  });

  it('returns the unknown-item error for a key whose number does not exist', async () => {
    const client = createClient({
      apps: [createBuilder({ data: { id: 'app-9', item_key: 'INTAKE' }, error: null })],
      feedback: [createBuilder({ data: null, error: null })],
    });

    const outcome = await resolveFeedbackRef(client, 'INTAKE-999');

    expect(outcome).toEqual({ ok: false, error: "No feedback item 'INTAKE-999'. Use list_feedback to find valid keys." });
  });

  it('returns the unknown-item error for an unknown uuid', async () => {
    const client = createClient({ feedback: [createBuilder({ data: null, error: null })] });

    const outcome = await resolveFeedbackRef(client, FEEDBACK_UUID);

    expect(outcome).toEqual({ ok: false, error: `No feedback item '${FEEDBACK_UUID}'. Use list_feedback to find valid keys.` });
  });

  it('rejects malformed input without querying', async () => {
    const client = createClient({});

    for (const ref of ['not-a-key', '42', 'INTAKE-', 'INTAKE-0', '']) {
      const outcome = await resolveFeedbackRef(client, ref);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error).toContain('list_feedback');
    }
    expect(client.from).not.toHaveBeenCalled();
  });
});

describe('listApps', () => {
  it('returns all apps including their item_key', async () => {
    const apps = [{ id: 'app-1', name: 'My App', slug: 'my-app', item_key: 'MYAPP', description: null, platforms: ['web'] }];
    const appsBuilder = createBuilder({ data: apps, error: null });
    const client = createClient({ apps: [appsBuilder] });

    const outcome = await listApps(client);

    expect(outcome).toEqual({ ok: true, data: { apps } });
    expect(selectArgOf(appsBuilder)).toContain('item_key');
  });

  it('throws on database error', async () => {
    const client = createClient({ apps: [createBuilder({ data: null, error: new Error('boom') })] });
    await expect(listApps(client)).rejects.toThrow('boom');
  });
});

describe('listFeedback', () => {
  it('returns feedback for an app with keys, applying filters', async () => {
    const items = [{ id: 'f-1', number: 7, type: 'bug', title: 'Crash', description: 'It crashes', status: 'open', vote_count: 3, platform: 'web', version: null, created_at: '2026-08-01T00:00:00Z' }];
    const appBuilder = createBuilder({ data: APP, error: null });
    const feedbackBuilder = createBuilder({ data: items, error: null });
    const client = createClient({ apps: [appBuilder], feedback: [feedbackBuilder] });

    const outcome = await listFeedback(client, 'my-app', { status: 'open', type: 'bug' });

    expect(outcome).toEqual({ ok: true, data: { app: APP, feedback: [{ ...items[0], key: 'MYAPP-7' }] } });
    expect(selectArgOf(appBuilder)).toContain('item_key');
    // status and type filters were applied on top of the app_id filter
    const eqArgs = eqArgsOf(feedbackBuilder);
    expect(eqArgs).toContainEqual(['app_id', 'app-1']);
    expect(eqArgs).toContainEqual(['status', 'open']);
    expect(eqArgs).toContainEqual(['type', 'bug']);
    // newest first
    expect(feedbackBuilder.order).toHaveBeenCalledWith('created_at', { ascending: false });
    // number selected, no PII columns selected
    const selectArg = selectArgOf(feedbackBuilder);
    expect(selectArg).toContain('number');
    expect(selectArg).not.toContain('submitter_email');
    expect(selectArg).not.toContain('notify_on_updates');
  });

  it('returns a helpful error for an unknown app slug', async () => {
    const client = createClient({ apps: [createBuilder({ data: null, error: null })] });

    const outcome = await listFeedback(client, 'nope', {});

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain("No app with slug 'nope'");
      expect(outcome.error).toContain('list_apps');
    }
  });
});

describe('getVersionPlan', () => {
  const PLAN_ITEM = { id: 'f-1', number: 7, type: 'bug', title: 'Crash', description: 'It crashes', status: 'planned', vote_count: 3, platform: 'web', version: '1.3.0', created_at: '2026-06-01T00:00:00Z' };
  const GROUP_ROW = {
    id: 'rg-1',
    semver: '1.3.0',
    title: 'Summer release',
    notes: 'Focus on stability',
    created_at: '2026-07-01T00:00:00Z',
    release_group_platforms: [
      { platform: 'web', version: '1.3.0', status: 'planned', released_at: null },
    ],
    feedback_release_targets: [
      { platform: 'web', feedback: { ...PLAN_ITEM } },
      { platform: 'ios', feedback: { ...PLAN_ITEM } },
    ],
  };

  it('returns release info with keyed feedback deduped across target platforms', async () => {
    const client = createClient({
      apps: [createBuilder({ data: APP, error: null })],
      release_groups: [createBuilder({ data: GROUP_ROW, error: null })],
    });

    const outcome = await getVersionPlan(client, 'my-app', '1.3.0');

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = outcome.data as any;
      expect(data.release).toEqual({ semver: '1.3.0', title: 'Summer release', notes: 'Focus on stability', created_at: '2026-07-01T00:00:00Z' });
      expect(data.platforms).toHaveLength(1);
      expect(data.items).toHaveLength(1);
      expect(data.items[0].id).toBe('f-1');
      expect(data.items[0].key).toBe('MYAPP-7');
      expect(data.items[0].target_platforms).toEqual(['web', 'ios']);
    }
  });

  it('lists available versions when the version is unknown', async () => {
    const client = createClient({
      apps: [createBuilder({ data: APP, error: null })],
      release_groups: [
        createBuilder({ data: null, error: null }),
        createBuilder({ data: [{ semver: '1.2.0' }, { semver: '1.1.0' }], error: null }),
      ],
    });

    const outcome = await getVersionPlan(client, 'my-app', '9.9.9');

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toContain("No release '9.9.9'");
      expect(outcome.error).toContain('1.2.0');
      expect(outcome.error).toContain('1.1.0');
    }
  });

  it('returns a helpful error for an unknown app slug', async () => {
    const client = createClient({ apps: [createBuilder({ data: null, error: null })] });

    const outcome = await getVersionPlan(client, 'nope', '1.0.0');

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("No app with slug 'nope'");
  });
});

describe('getFeedback', () => {
  const ITEM = { id: 'f-42', number: 42, type: 'feature', title: 'Dark mode', description: 'Please add dark mode', status: 'planned', vote_count: 12, platform: null, version: '1.3.0', created_at: '2026-05-01T00:00:00Z' };

  it('returns the item by key with its key, comments and attachment urls', async () => {
    const comments = [{ id: 'c-1', content: 'Working on it', is_admin: true, created_at: '2026-05-02T00:00:00Z' }];
    const commentsBuilder = createBuilder({ data: comments, error: null });
    const itemBuilder = createBuilder({ data: ITEM, error: null });
    const client = createClient({
      apps: [createBuilder({ data: { id: 'app-9', item_key: 'INTAKE' }, error: null })],
      feedback: [createBuilder({ data: { id: 'f-42', number: 42, app_id: 'app-9' }, error: null }), itemBuilder],
      comments: [commentsBuilder],
      feedback_attachments: [createBuilder({ data: [{ image_url: 'https://x/img.png' }], error: null })],
    });

    const outcome = await getFeedback(client, 'INTAKE-42');

    expect(outcome).toEqual({
      ok: true,
      data: { feedback: { ...ITEM, key: 'INTAKE-42' }, comments, attachments: ['https://x/img.png'] },
    });
    expect(eqArgsOf(itemBuilder)).toContainEqual(['id', 'f-42']);
    expect(eqArgsOf(commentsBuilder)).toContainEqual(['feedback_id', 'f-42']);
    // no PII selected
    expect(selectArgOf(itemBuilder)).not.toContain('submitter_email');
    expect(selectArgOf(commentsBuilder)).not.toContain('commenter_email');
    expect(selectArgOf(commentsBuilder)).not.toContain('notify_on_reply');
  });

  it('still accepts a uuid', async () => {
    const client = createClient({
      feedback: [createBuilder({ data: { ...REF_ROW, id: FEEDBACK_UUID }, error: null }), createBuilder({ data: { ...ITEM, id: FEEDBACK_UUID, number: 7 }, error: null })],
      apps: [createBuilder({ data: REF_APP, error: null })],
      comments: [createBuilder({ data: [], error: null })],
      feedback_attachments: [createBuilder({ data: [], error: null })],
    });

    const outcome = await getFeedback(client, FEEDBACK_UUID);

    expect(outcome.ok).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (outcome.ok) expect((outcome.data as any).feedback.key).toBe('MYAPP-7');
  });

  it('returns a helpful error for an unknown key', async () => {
    const client = createClient({ apps: [createBuilder({ data: null, error: null })] });

    const outcome = await getFeedback(client, 'NOPE-1');

    expect(outcome).toEqual({ ok: false, error: "No feedback item 'NOPE-1'. Use list_feedback to find valid keys." });
  });
});

describe('updateStatus', () => {
  const UPDATED_ROW = {
    id: 'f-1', number: 7, type: 'bug', title: 'Crash', description: 'It crashes', status: 'completed',
    vote_count: 3, platform: 'web', version: '1.3.0', created_at: '2026-06-01T00:00:00Z',
    app_id: 'app-1', submitter_email: 'user@example.com', notify_on_updates: true,
  };
  const NOTIFY_APP = { id: 'app-1', name: 'My App', slug: 'my-app', item_key: 'MYAPP' };

  function buildClient(updatedRow: unknown) {
    const updateBuilder = createBuilder({ data: updatedRow, error: null });
    const client = createClient({
      apps: [createBuilder({ data: REF_APP, error: null }), createBuilder({ data: NOTIFY_APP, error: null })],
      feedback: [createBuilder({ data: REF_ROW, error: null }), updateBuilder],
    });
    return { client, updateBuilder };
  }

  it('updates the status by key and notifies an opted-in submitter with the key parts', async () => {
    const notify = vi.fn(async () => undefined);
    const { client, updateBuilder } = buildClient(UPDATED_ROW);

    const outcome = await updateStatus(client, 'MYAPP-7', 'completed', notify);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = outcome.data as any;
      expect(data.notified).toBe(true);
      expect(data.feedback.status).toBe('completed');
      expect(data.feedback.key).toBe('MYAPP-7');
      const serialized = JSON.stringify(data);
      expect(serialized).not.toContain('submitter_email');
      expect(serialized).not.toContain('notify_on_updates');
      expect(serialized).not.toContain('user@example.com');
      expect(serialized).not.toContain('app_id');
    }
    expect(updateBuilder.update).toHaveBeenCalledWith({ status: 'completed' });
    expect(eqArgsOf(updateBuilder)).toContainEqual(['id', 'f-1']);
    expect(notify).toHaveBeenCalledWith({
      type: 'status_change',
      feedback: { id: 'f-1', number: 7, type: 'bug', title: 'Crash', status: 'completed', submitter_email: 'user@example.com', notify_on_updates: true },
      appName: 'My App',
      appSlug: 'my-app',
      appKey: 'MYAPP',
    });
  });

  it('skips notification when the submitter opted out', async () => {
    const notify = vi.fn(async () => undefined);
    const { client } = buildClient({ ...UPDATED_ROW, notify_on_updates: false });

    const outcome = await updateStatus(client, 'MYAPP-7', 'completed', notify);

    expect(outcome.ok).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (outcome.ok) expect((outcome.data as any).notified).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('returns notified false when the notifier throws, without failing', async () => {
    const notify = vi.fn(async () => { throw new Error('smtp down'); });
    const { client } = buildClient(UPDATED_ROW);

    const outcome = await updateStatus(client, 'MYAPP-7', 'completed', notify);

    expect(outcome.ok).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (outcome.ok) expect((outcome.data as any).notified).toBe(false);
  });

  it('returns a helpful error for an unknown item without updating', async () => {
    const notify = vi.fn(async () => undefined);
    const client = createClient({ feedback: [createBuilder({ data: null, error: null })] });

    const outcome = await updateStatus(client, FEEDBACK_UUID, 'completed', notify);

    expect(outcome).toEqual({ ok: false, error: `No feedback item '${FEEDBACK_UUID}'. Use list_feedback to find valid keys.` });
    expect(client.from).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('addComment', () => {
  const FEEDBACK_ROW = {
    id: 'f-1', number: 7, type: 'bug', title: 'Crash',
    submitter_email: 'reporter@example.com', notify_on_updates: true, app_id: 'app-1',
  };
  const CREATED = { id: 'c-9', content: 'Fixed in 1.3.0', is_admin: true, created_at: '2026-08-07T00:00:00Z' };
  const COMMENTERS = [
    { commenter_email: 'alice@example.com' },
    { commenter_email: 'alice@example.com' },
    { commenter_email: 'reporter@example.com' },
    { commenter_email: 'bob@example.com' },
  ];

  function buildClient(overrides?: { feedbackRow?: unknown; commenters?: unknown[] }) {
    return createClient({
      apps: [
        createBuilder({ data: REF_APP, error: null }),
        createBuilder({ data: { id: 'app-1', name: 'My App', slug: 'my-app', item_key: 'MYAPP' }, error: null }),
      ],
      feedback: [
        createBuilder({ data: REF_ROW, error: null }),
        createBuilder({ data: overrides?.feedbackRow === undefined ? FEEDBACK_ROW : overrides.feedbackRow, error: null }),
      ],
      comments: [
        createBuilder({ data: CREATED, error: null }),
        createBuilder({ data: overrides?.commenters ?? COMMENTERS, error: null }),
      ],
    });
  }

  it('creates the comment by key and sends both notification types with dedupe', async () => {
    const notify = vi.fn(async () => undefined);
    const client = buildClient();

    const outcome = await addComment(client, 'myapp-7', 'Fixed in 1.3.0', notify);

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = outcome.data as any;
      expect(data.comment).toEqual(CREATED);
      // submitter + alice + bob (deduped, submitter excluded from reply list)
      expect(data.notifications_sent).toBe(3);
      expect(JSON.stringify(data)).not.toContain('@example.com');
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const commentsInsert = (client.from as any).mock.results
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((r: any) => r.value)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .find((b: any) => b.insert.mock.calls.length > 0);
    expect(commentsInsert.insert).toHaveBeenCalledWith({ feedback_id: 'f-1', content: 'Fixed in 1.3.0', is_admin: true });
    const payloads = notify.mock.calls.map(([p]) => p);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const types = payloads.map((p: any) => p.type);
    expect(types.filter((t: string) => t === 'admin_comment')).toHaveLength(1);
    expect(types.filter((t: string) => t === 'admin_reply_to_comment')).toHaveLength(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const replies = payloads.filter((p: any) => p.type === 'admin_reply_to_comment') as any[];
    expect(replies.map((p) => p.commenterEmail).sort()).toEqual(['alice@example.com', 'bob@example.com']);
    for (const reply of replies) {
      expect(reply.appKey).toBe('MYAPP');
      expect(reply.feedback.number).toBe(7);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adminComment = payloads.find((p: any) => p.type === 'admin_comment') as any;
    expect(adminComment.feedback.submitter_email).toBe('reporter@example.com');
    expect(adminComment.feedback.number).toBe(7);
    expect(adminComment.comment).toBe('Fixed in 1.3.0');
    expect(adminComment.appName).toBe('My App');
    expect(adminComment.appSlug).toBe('my-app');
    expect(adminComment.appKey).toBe('MYAPP');
  });

  it('sends nothing when submitter opted out and no reply subscribers', async () => {
    const notify = vi.fn(async () => undefined);
    const client = buildClient({ feedbackRow: { ...FEEDBACK_ROW, notify_on_updates: false }, commenters: [] });

    const outcome = await addComment(client, 'MYAPP-7', 'Noted', notify);

    expect(outcome.ok).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (outcome.ok) expect((outcome.data as any).notifications_sent).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it('counts only successful sends when the notifier fails intermittently', async () => {
    const notify = vi.fn(async () => undefined)
      .mockRejectedValueOnce(new Error('smtp down'));

    const outcome = await addComment(buildClient(), 'MYAPP-7', 'Fixed in 1.3.0', notify);

    expect(outcome.ok).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (outcome.ok) expect((outcome.data as any).notifications_sent).toBe(2);
  });

  it('rejects empty and too-long content', async () => {
    const notify = vi.fn(async () => undefined);

    const empty = await addComment(buildClient(), 'MYAPP-7', '   ', notify);
    expect(empty.ok).toBe(false);

    const long = await addComment(buildClient(), 'MYAPP-7', 'x'.repeat(5001), notify);
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error).toContain('5000');
  });

  it('returns a helpful error for an unknown item', async () => {
    const notify = vi.fn(async () => undefined);
    const client = createClient({ feedback: [createBuilder({ data: null, error: null })] });

    const outcome = await addComment(client, FEEDBACK_UUID, 'Hello', notify);

    expect(outcome).toEqual({ ok: false, error: `No feedback item '${FEEDBACK_UUID}'. Use list_feedback to find valid keys.` });
    expect(client.from).not.toHaveBeenCalledWith('comments');
  });
});

describe('resolveTargetPlatforms', () => {
  const APP_PLATFORMS = ['ios', 'android'];

  it('gives a feature every platform of the app', () => {
    expect(resolveTargetPlatforms({ type: 'feature', platform: null, appPlatforms: APP_PLATFORMS }))
      .toEqual({ ok: true, platforms: ['ios', 'android'] });
  });

  it('gives a bug its own platform', () => {
    expect(resolveTargetPlatforms({ type: 'bug', platform: 'android', appPlatforms: APP_PLATFORMS }))
      .toEqual({ ok: true, platforms: ['android'] });
  });

  it('falls back to every platform for a bug without one', () => {
    expect(resolveTargetPlatforms({ type: 'bug', platform: null, appPlatforms: APP_PLATFORMS }))
      .toEqual({ ok: true, platforms: ['ios', 'android'] });
  });

  it('lets an explicit list override the default, deduplicated', () => {
    expect(resolveTargetPlatforms({ requested: ['all', 'all'], type: 'bug', platform: 'android', appPlatforms: APP_PLATFORMS }))
      .toEqual({ ok: true, platforms: ['all'] });
  });

  it('rejects a platform the app does not have', () => {
    const outcome = resolveTargetPlatforms({ requested: ['web'], type: 'feature', platform: null, appPlatforms: APP_PLATFORMS });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("Unknown platform(s) web. Allowed: ios, android, all.");
  });
});

describe('setVersion', () => {
  const BUG = { id: 'f-1', type: 'bug', platform: 'android', app_id: 'app-1' };
  const FEATURE = { id: 'f-2', type: 'feature', platform: null, app_id: 'app-1' };
  const APP_ROW = { ...APP, platforms: ['ios', 'android'] };
  const GROUP = { id: 'rg-1', semver: '2.6.1' };
  const UPDATED = {
    id: 'f-1', number: 7, type: 'bug', title: 'Crash', description: 'It crashes', status: 'completed',
    vote_count: 3, platform: 'android', version: '2.6.1', created_at: '2026-06-01T00:00:00Z',
  };

  // Resolving a key reads apps[0] then feedback[0]; setVersion's own reads follow.
  function clientFor(feedback: { id: string }, targetsPerPlatform: number) {
    const platformBuilders = [] as ReturnType<typeof createBuilder>[];
    const targetBuilders = [] as ReturnType<typeof createBuilder>[];
    for (let i = 0; i < targetsPerPlatform; i++) {
      platformBuilders.push(createBuilder({ data: { status: 'released', released_at: '2026-09-01T00:00:00Z' }, error: null }));
      platformBuilders.push(createBuilder({ data: null, error: null }));
      targetBuilders.push(createBuilder({ data: null, error: null }));
      targetBuilders.push(createBuilder({ data: null, error: null }));
    }
    const builders = {
      feedback: [
        createBuilder({ data: { ...REF_ROW, id: feedback.id }, error: null }),
        createBuilder({ data: feedback, error: null }),
        createBuilder({ data: { ...UPDATED, id: feedback.id }, error: null }),
      ],
      apps: [createBuilder({ data: REF_APP, error: null }), createBuilder({ data: APP_ROW, error: null })],
      release_groups: [createBuilder({ data: GROUP, error: null })],
      release_group_platforms: platformBuilders,
      feedback_release_targets: targetBuilders,
    };
    return { client: createClient(builders), builders };
  }

  it('targets a bug at its own platform and mirrors the legacy version column', async () => {
    const { client, builders } = clientFor(BUG, 1);

    const outcome = await setVersion(client, 'MYAPP-7', '2.6.1');

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = outcome.data as any;
      expect(data.target_platforms).toEqual(['android']);
      expect(data.release.semver).toBe('2.6.1');
      expect(data.feedback.version).toBe('2.6.1');
      expect(data.feedback.key).toBe('MYAPP-7');
      expect(JSON.stringify(data)).not.toContain('app_id');
    }
    // Existing platform row keeps its released state.
    expect(builders.release_group_platforms[1].upsert).toHaveBeenCalledWith(
      { release_group_id: 'rg-1', platform: 'android', version: '2.6.1', status: 'released', released_at: '2026-09-01T00:00:00Z' },
      { onConflict: 'release_group_id,platform' }
    );
    // A per-platform target replaces that platform's and any "all" target.
    expect(builders.feedback_release_targets[0].delete).toHaveBeenCalled();
    expect(builders.feedback_release_targets[0].or).toHaveBeenCalledWith('platform.eq.android,platform.eq.all');
    expect(builders.feedback_release_targets[1].upsert).toHaveBeenCalledWith(
      { feedback_id: 'f-1', release_group_id: 'rg-1', platform: 'android' },
      { onConflict: 'feedback_id,release_group_id,platform' }
    );
    expect(builders.feedback[2].update).toHaveBeenCalledWith({ version: '2.6.1' });
  });

  it('targets a feature at every platform of the app', async () => {
    const { client, builders } = clientFor(FEATURE, 2);

    const outcome = await setVersion(client, 'MYAPP-7', '2.6.1');

    expect(outcome.ok).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (outcome.ok) expect((outcome.data as any).target_platforms).toEqual(['ios', 'android']);
    expect(builders.feedback_release_targets[1].upsert).toHaveBeenCalledWith(
      expect.objectContaining({ feedback_id: 'f-2', platform: 'ios' }), expect.anything()
    );
    expect(builders.feedback_release_targets[3].upsert).toHaveBeenCalledWith(
      expect.objectContaining({ feedback_id: 'f-2', platform: 'android' }), expect.anything()
    );
  });

  it('replaces every per-platform target when assigning to all', async () => {
    const { client, builders } = clientFor(BUG, 1);

    const outcome = await setVersion(client, 'MYAPP-7', '2.6.1', ['all']);

    expect(outcome.ok).toBe(true);
    expect(builders.feedback_release_targets[0].delete).toHaveBeenCalled();
    expect(builders.feedback_release_targets[0].or).not.toHaveBeenCalled();
  });

  it('refuses an unknown release and lists the existing ones', async () => {
    const client = createClient({
      feedback: [createBuilder({ data: REF_ROW, error: null }), createBuilder({ data: BUG, error: null })],
      apps: [createBuilder({ data: REF_APP, error: null }), createBuilder({ data: APP_ROW, error: null })],
      release_groups: [
        createBuilder({ data: null, error: null }),
        createBuilder({ data: [{ semver: '2.6.1' }, { semver: '2.6.0' }], error: null }),
      ],
    });

    const outcome = await setVersion(client, 'MYAPP-7', '9.9.9');

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toBe("No release '9.9.9' for this app. Available versions: 2.6.1, 2.6.0. Create a new release with create_release.");
    expect(client.from).not.toHaveBeenCalledWith('feedback_release_targets');
  });

  it('returns a helpful error for an unknown item', async () => {
    const client = createClient({ apps: [createBuilder({ data: null, error: null })] });

    const outcome = await setVersion(client, 'NOPE-1', '2.6.1');

    expect(outcome).toEqual({ ok: false, error: "No feedback item 'NOPE-1'. Use list_feedback to find valid keys." });
    expect(client.from).not.toHaveBeenCalledWith('release_groups');
  });
});

describe('createFeedback', () => {
  const APP_ROW = { ...APP, platforms: ['ios', 'android'] };
  const CREATED = {
    id: 'f-new', number: 762, type: 'bug', title: 'Sodium', description: 'Desc',
    status: 'open', vote_count: 0, platform: 'ios', version: null, created_at: '2026-11-18T00:00:00Z',
  };

  function insertArgOf(builder: ReturnType<typeof createBuilder>): Record<string, unknown> {
    return builder.calls.find(([m]: [string, unknown[]]) => m === 'insert')?.[1][0] as Record<string, unknown>;
  }

  it('inserts a bug on its platform and returns it with its key', async () => {
    const appBuilder = createBuilder({ data: APP_ROW, error: null });
    const feedbackBuilder = createBuilder({ data: CREATED, error: null });
    const client = createClient({ apps: [appBuilder], feedback: [feedbackBuilder] });

    const outcome = await createFeedback(client, {
      app: 'my-app', type: 'bug', title: '  Sodium  ', description: ' Desc ', platform: 'ios',
    });

    expect(outcome).toEqual({ ok: true, data: { feedback: { ...CREATED, key: 'MYAPP-762' } } });
    expect(insertArgOf(feedbackBuilder)).toEqual({
      app_id: 'app-1', type: 'bug', title: 'Sodium', description: 'Desc', platform: 'ios',
      status: 'open', vote_count: 0, submitter_email: null, notify_on_updates: false,
    });
    expect(selectArgOf(feedbackBuilder)).toBe(FEEDBACK_COLUMNS);
  });

  it('defaults a bug to the only platform of a single-platform app', async () => {
    const appBuilder = createBuilder({ data: { ...APP, platforms: ['ios'] }, error: null });
    const feedbackBuilder = createBuilder({ data: CREATED, error: null });
    const client = createClient({ apps: [appBuilder], feedback: [feedbackBuilder] });

    await createFeedback(client, { app: 'my-app', type: 'bug', title: 'T', description: 'D' });

    expect(insertArgOf(feedbackBuilder).platform).toBe('ios');
  });

  it('requires a platform for a bug when the app has several', async () => {
    const appBuilder = createBuilder({ data: APP_ROW, error: null });
    const feedbackBuilder = createBuilder({ data: CREATED, error: null });
    const client = createClient({ apps: [appBuilder], feedback: [feedbackBuilder] });

    const outcome = await createFeedback(client, { app: 'my-app', type: 'bug', title: 'T', description: 'D' });

    expect(outcome).toEqual({ ok: false, error: 'A bug needs a platform. Allowed: ios, android.' });
    expect(feedbackBuilder.insert).not.toHaveBeenCalled();
  });

  it('rejects a platform the app does not have', async () => {
    const appBuilder = createBuilder({ data: APP_ROW, error: null });
    const feedbackBuilder = createBuilder({ data: CREATED, error: null });
    const client = createClient({ apps: [appBuilder], feedback: [feedbackBuilder] });

    const outcome = await createFeedback(client, {
      app: 'my-app', type: 'bug', title: 'T', description: 'D', platform: 'web',
    });

    expect(outcome).toEqual({ ok: false, error: "Unknown platform 'web'. Allowed: ios, android." });
    expect(feedbackBuilder.insert).not.toHaveBeenCalled();
  });

  it('stores a feature without a platform and with the given status', async () => {
    const appBuilder = createBuilder({ data: APP_ROW, error: null });
    const feedbackBuilder = createBuilder({ data: { ...CREATED, type: 'feature', platform: null }, error: null });
    const client = createClient({ apps: [appBuilder], feedback: [feedbackBuilder] });

    await createFeedback(client, {
      app: 'my-app', type: 'feature', title: 'T', description: 'D', platform: 'ios', status: 'planned',
    });

    expect(insertArgOf(feedbackBuilder)).toMatchObject({ type: 'feature', platform: null, status: 'planned' });
  });

  it('rejects empty and too-long title or description without querying', async () => {
    const client = createClient({});
    const base = { app: 'my-app', type: 'bug', title: 'T', description: 'D', platform: 'ios' };

    expect(await createFeedback(client, { ...base, title: '   ' }))
      .toEqual({ ok: false, error: 'Title must not be empty.' });
    expect(await createFeedback(client, { ...base, title: 'x'.repeat(201) }))
      .toEqual({ ok: false, error: 'Title too long (max 200 characters).' });
    expect(await createFeedback(client, { ...base, description: '' }))
      .toEqual({ ok: false, error: 'Description must not be empty.' });
    expect(await createFeedback(client, { ...base, description: 'x'.repeat(10001) }))
      .toEqual({ ok: false, error: 'Description too long (max 10000 characters).' });
    expect(client.from).not.toHaveBeenCalled();
  });

  it('returns a helpful error for an unknown app slug', async () => {
    const appBuilder = createBuilder({ data: null, error: null });
    const client = createClient({ apps: [appBuilder] });

    const outcome = await createFeedback(client, { app: 'nope', type: 'bug', title: 'T', description: 'D' });

    expect(outcome).toEqual({ ok: false, error: "No app with slug 'nope'. Use list_apps to see valid slugs." });
  });
});

describe('createRelease', () => {
  const MULTI_APP = { ...APP, platforms: ['ios', 'android'] };
  const GROUP = { id: 'rg-new', semver: '2.8.3', title: null, notes: null, created_at: '2026-11-30T00:00:00Z' };

  function argOf(builder: ReturnType<typeof createBuilder>, method: string): unknown[] | undefined {
    return builder.calls.find(([m]: [string, unknown[]]) => m === method)?.[1];
  }

  function clientFor(app: unknown, opts: { existing?: unknown; platformRows?: unknown[]; extraUpserts?: number } = {}) {
    const upserts = Array.from({ length: 1 + (opts.extraUpserts ?? 0) }, () => createBuilder({ data: null, error: null }));
    const builders = {
      apps: [createBuilder({ data: app, error: null })],
      release_groups: [
        createBuilder({ data: opts.existing ?? null, error: null }),
        createBuilder({ data: GROUP, error: null }),
      ],
      release_group_platforms: [
        ...upserts,
        createBuilder({ data: opts.platformRows ?? [], error: null }),
      ],
    };
    return { client: createClient(builders), builders };
  }

  it('creates a planned release with the default all row for a multi-platform app', async () => {
    const rows = [{ platform: 'all', version: '2.8.3', status: 'planned', released_at: null }];
    const { client, builders } = clientFor(MULTI_APP, { platformRows: rows });

    const outcome = await createRelease(client, { app: 'my-app', version: ' 2.8.3 ' });

    expect(outcome).toEqual({
      ok: true,
      data: {
        app: APP,
        release: { semver: '2.8.3', title: null, notes: null, created_at: '2026-11-30T00:00:00Z' },
        platforms: rows,
      },
    });
    // Same release_groups row the admin UI's upsert writes: app and semver only.
    expect(argOf(builders.release_groups[1], 'insert')).toEqual([{ app_id: 'app-1', semver: '2.8.3' }]);
    expect(builders.release_groups[1].upsert).not.toHaveBeenCalled();
    expect(argOf(builders.release_group_platforms[0], 'upsert')).toEqual([
      { release_group_id: 'rg-new', platform: 'all', version: '2.8.3', status: 'planned', released_at: null },
      { onConflict: 'release_group_id,platform', ignoreDuplicates: true },
    ]);
    expect(eqArgsOf(builders.release_group_platforms[1])).toContainEqual(['release_group_id', 'rg-new']);
  });

  it('uses the only platform as the default row of a single-platform app', async () => {
    const { client, builders } = clientFor({ ...APP, platforms: ['ios'] });

    const outcome = await createRelease(client, { app: 'my-app', version: '1.0.0' });

    expect(outcome.ok).toBe(true);
    expect(argOf(builders.release_group_platforms[0], 'upsert')?.[0]).toMatchObject({ platform: 'ios', status: 'planned' });
  });

  it('adds a planned row per requested platform next to the default one', async () => {
    const { client, builders } = clientFor(MULTI_APP, { extraUpserts: 1 });

    const outcome = await createRelease(client, { app: 'my-app', version: '2.8.3', platforms: ['ios', 'ios', 'all'] });

    expect(outcome.ok).toBe(true);
    const written = builders.release_group_platforms.slice(0, 2).map((b) => argOf(b, 'upsert')?.[0]);
    expect(written).toEqual([
      { release_group_id: 'rg-new', platform: 'all', version: '2.8.3', status: 'planned', released_at: null },
      { release_group_id: 'rg-new', platform: 'ios', version: '2.8.3', status: 'planned', released_at: null },
    ]);
  });

  it('refuses an existing version without writing anything', async () => {
    const { client, builders } = clientFor(MULTI_APP, { existing: { id: 'rg-old' } });

    const outcome = await createRelease(client, { app: 'my-app', version: '2.8.3' });

    expect(outcome).toEqual({
      ok: false,
      error: "Release '2.8.3' already exists for app 'my-app'. Use get_version_plan to inspect it or set_version to assign items to it.",
    });
    expect(builders.release_groups[1].insert).not.toHaveBeenCalled();
    expect(client.from).not.toHaveBeenCalledWith('release_group_platforms');
  });

  it('reports a duplicate created concurrently (unique violation) without further writes', async () => {
    const clash = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const client = createClient({
      apps: [createBuilder({ data: MULTI_APP, error: null })],
      release_groups: [createBuilder({ data: null, error: null }), createBuilder({ data: null, error: clash })],
    });

    const outcome = await createRelease(client, { app: 'my-app', version: '2.8.3' });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('already exists');
    expect(client.from).not.toHaveBeenCalledWith('release_group_platforms');
  });

  it('rejects versions that are not semver without querying', async () => {
    const client = createClient({});

    for (const version of ['', '2.8', 'v2.8.3', '2.8.3.1', '02.8.3', 'latest']) {
      const outcome = await createRelease(client, { app: 'my-app', version });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error).toContain('semver');
    }
    expect(client.from).not.toHaveBeenCalled();
  });

  it('accepts pre-release and build metadata', async () => {
    const { client } = clientFor(MULTI_APP);

    expect((await createRelease(client, { app: 'my-app', version: '3.0.0-beta.1+42' })).ok).toBe(true);
  });

  it('rejects unknown platforms and all for a single-platform app before writing', async () => {
    const multi = clientFor(MULTI_APP);
    expect(await createRelease(multi.client, { app: 'my-app', version: '2.8.3', platforms: ['web'] }))
      .toEqual({ ok: false, error: 'Unknown platform(s) web. Allowed: all, ios, android.' });
    expect(multi.client.from).not.toHaveBeenCalledWith('release_groups');

    const single = clientFor({ ...APP, platforms: ['ios'] });
    expect(await createRelease(single.client, { app: 'my-app', version: '2.8.3', platforms: ['all'] }))
      .toEqual({ ok: false, error: 'Unknown platform(s) all. Allowed: ios.' });
    expect(single.client.from).not.toHaveBeenCalledWith('release_groups');
  });

  it('refuses an app without platforms', async () => {
    const { client } = clientFor({ ...APP, platforms: [] });

    const outcome = await createRelease(client, { app: 'my-app', version: '2.8.3' });

    expect(outcome.ok).toBe(false);
    expect(client.from).not.toHaveBeenCalledWith('release_groups');
  });

  it('returns a helpful error for an unknown app slug', async () => {
    const { client } = clientFor(null);

    const outcome = await createRelease(client, { app: 'nope', version: '2.8.3' });

    expect(outcome).toEqual({ ok: false, error: "No app with slug 'nope'. Use list_apps to see valid slugs." });
  });
});

// Minimal valid file headers for each supported type.
const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00];
const JPEG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00];
const GIF_BYTES = [...'GIF89a'].map((c) => c.charCodeAt(0));
const WEBP_BYTES = [...'RIFF\x00\x00\x00\x00WEBPVP8 '].map((c) => c.charCodeAt(0));
const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');

function createStorage(opts: { uploadError?: Error | null } = {}) {
  const bucket = {
    upload: vi.fn(async () => ({ data: {}, error: opts.uploadError ?? null })),
    getPublicUrl: vi.fn((path: string) => ({
      data: { publicUrl: `https://example.supabase.co/storage/v1/object/public/feedback-attachments/${path}` },
    })),
    remove: vi.fn(async () => ({ data: null, error: null })),
  };
  return { bucket, storage: { from: vi.fn(() => bucket) } };
}

describe('decodeImage', () => {
  it('accepts each supported type, with or without a data URL prefix', () => {
    for (const [type, bytes] of [
      ['image/png', PNG_BYTES], ['image/jpeg', JPEG_BYTES], ['image/gif', GIF_BYTES], ['image/webp', WEBP_BYTES],
    ] as Array<[string, number[]]>) {
      const plain = decodeImage({ data: b64(bytes), content_type: type });
      expect(plain.ok).toBe(true);
      const prefixed = decodeImage({ data: `data:${type};base64,${b64(bytes)}`, content_type: type });
      expect(prefixed.ok).toBe(true);
      if (prefixed.ok) expect(Array.from(prefixed.image.bytes)).toEqual(bytes);
    }
  });

  it('rejects other content types such as svg and html', () => {
    for (const type of ['image/svg+xml', 'text/html', 'application/pdf']) {
      const outcome = decodeImage({ data: b64(PNG_BYTES), content_type: type });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error).toContain('Unsupported content type');
    }
  });

  it('rejects bytes that do not match the declared type', () => {
    const outcome = decodeImage({ data: b64([...'<script>alert(1)</script>'].map((c) => c.charCodeAt(0))), content_type: 'image/png' });
    expect(outcome).toEqual({ ok: false, error: 'Image data is not a image/png file.' });
  });

  it('rejects invalid base64, empty data and a mismatching data URL type', () => {
    expect(decodeImage({ data: 'not base64!!', content_type: 'image/png' }).ok).toBe(false);
    expect(decodeImage({ data: '  ', content_type: 'image/png' }).ok).toBe(false);
    expect(decodeImage({ data: `data:image/gif;base64,${b64(PNG_BYTES)}`, content_type: 'image/png' }).ok).toBe(false);
  });

  it('rejects images over 5 MB without decoding them', () => {
    const big = 'A'.repeat(Math.ceil((MAX_ATTACHMENT_BYTES + 3) / 3) * 4);
    const outcome = decodeImage({ data: big, content_type: 'image/png' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain('too large');
  });
});

describe('addAttachment', () => {
  it('uploads like the web form, records the row and returns the public URL', async () => {
    const { bucket, storage } = createStorage();
    const row = { id: 'att-1', image_url: 'https://example/x.png', created_at: '2026-11-30T00:00:00Z' };
    const attachmentsBuilders = [
      createBuilder({ data: [{ id: 'old' }], error: null }),
      createBuilder({ data: row, error: null }),
    ];
    const client = {
      ...createClient({
        apps: [createBuilder({ data: REF_APP, error: null })],
        feedback: [createBuilder({ data: REF_ROW, error: null })],
        feedback_attachments: attachmentsBuilders,
      }),
      storage,
    };

    const outcome = await addAttachment(client, 'MYAPP-7', { data: b64(PNG_BYTES), content_type: 'image/png' });

    expect(outcome).toEqual({ ok: true, data: { feedback: { id: 'f-1', key: 'MYAPP-7' }, attachment: row } });
    expect(storage.from).toHaveBeenCalledWith('feedback-attachments');
    const [path, body, options] = bucket.upload.mock.calls[0] as unknown as [string, Uint8Array, unknown];
    expect(path).toMatch(/^screenshots\/f-1-1-\d+\.png$/);
    expect(Array.from(body)).toEqual(PNG_BYTES);
    expect(options).toEqual({ contentType: 'image/png', cacheControl: '3600', upsert: false });
    expect(attachmentsBuilders[1].insert).toHaveBeenCalledWith({
      feedback_id: 'f-1',
      image_url: `https://example.supabase.co/storage/v1/object/public/feedback-attachments/${path}`,
    });
  });

  it('validates the image before resolving the item or uploading', async () => {
    const { bucket, storage } = createStorage();
    const client = { ...createClient({}), storage };

    const outcome = await addAttachment(client, 'MYAPP-7', { data: b64(PNG_BYTES), content_type: 'image/svg+xml' });

    expect(outcome.ok).toBe(false);
    expect(client.from).not.toHaveBeenCalled();
    expect(bucket.upload).not.toHaveBeenCalled();
  });

  it('returns the unknown-item error without uploading', async () => {
    const { bucket, storage } = createStorage();
    const client = { ...createClient({ apps: [createBuilder({ data: null, error: null })] }), storage };

    const outcome = await addAttachment(client, 'NOPE-1', { data: b64(PNG_BYTES), content_type: 'image/png' });

    expect(outcome).toEqual({ ok: false, error: "No feedback item 'NOPE-1'. Use list_feedback to find valid keys." });
    expect(bucket.upload).not.toHaveBeenCalled();
  });

  it('removes the uploaded file when the row cannot be written', async () => {
    const { bucket, storage } = createStorage();
    const client = {
      ...createClient({
        apps: [createBuilder({ data: REF_APP, error: null })],
        feedback: [createBuilder({ data: REF_ROW, error: null })],
        feedback_attachments: [
          createBuilder({ data: [], error: null }),
          createBuilder({ data: null, error: new Error('insert failed') }),
        ],
      }),
      storage,
    };

    await expect(addAttachment(client, 'MYAPP-7', { data: b64(JPEG_BYTES), content_type: 'image/jpeg' }))
      .rejects.toThrow('insert failed');
    expect(bucket.remove).toHaveBeenCalledWith([expect.stringMatching(/^screenshots\/f-1-0-\d+\.jpg$/)]);
  });
});

describe('createFeedback with attachments', () => {
  const APP_ROW = { ...APP, platforms: ['ios', 'android'] };
  const CREATED = {
    id: 'f-new', number: 762, type: 'bug', title: 'T', description: 'D',
    status: 'open', vote_count: 0, platform: 'ios', version: null, created_at: '2026-11-18T00:00:00Z',
  };

  it('stores each image with its index and returns the URLs', async () => {
    const { bucket, storage } = createStorage();
    const client = {
      ...createClient({
        apps: [createBuilder({ data: APP_ROW, error: null })],
        feedback: [createBuilder({ data: CREATED, error: null })],
        feedback_attachments: [createBuilder({ data: { id: 'a', image_url: 'u1', created_at: 'c' }, error: null })],
      }),
      storage,
    };

    const outcome = await createFeedback(client, {
      app: 'my-app', type: 'bug', title: 'T', description: 'D', platform: 'ios',
      attachments: [
        { data: b64(PNG_BYTES), content_type: 'image/png' },
        { data: b64(GIF_BYTES), content_type: 'image/gif' },
      ],
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect((outcome.data as { attachments: string[] }).attachments).toEqual(['u1', 'u1']);
    const paths = bucket.upload.mock.calls.map((call) => (call as unknown as [string])[0]);
    expect(paths[0]).toMatch(/^screenshots\/f-new-0-\d+\.png$/);
    expect(paths[1]).toMatch(/^screenshots\/f-new-1-\d+\.gif$/);
  });

  it('rejects an invalid attachment before creating the item', async () => {
    const { storage } = createStorage();
    const client = { ...createClient({}), storage };

    const outcome = await createFeedback(client, {
      app: 'my-app', type: 'bug', title: 'T', description: 'D', platform: 'ios',
      attachments: [{ data: b64(PNG_BYTES), content_type: 'image/png' }, { data: 'xx', content_type: 'image/png' }],
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatch(/^Attachment 2: /);
    expect(client.from).not.toHaveBeenCalled();
  });

  it('rejects more than five attachments', async () => {
    const client = createClient({});
    const one = { data: b64(PNG_BYTES), content_type: 'image/png' };

    const outcome = await createFeedback(client, {
      app: 'my-app', type: 'feature', title: 'T', description: 'D', attachments: Array(6).fill(one),
    });

    expect(outcome).toEqual({ ok: false, error: 'Too many attachments (max 5).' });
  });

  it('keeps the item and reports a failed upload', async () => {
    const { storage } = createStorage({ uploadError: new Error('bucket down') });
    const client = {
      ...createClient({
        apps: [createBuilder({ data: APP_ROW, error: null })],
        feedback: [createBuilder({ data: CREATED, error: null })],
      }),
      storage,
    };

    const outcome = await createFeedback(client, {
      app: 'my-app', type: 'bug', title: 'T', description: 'D', platform: 'ios',
      attachments: [{ data: b64(PNG_BYTES), content_type: 'image/png' }],
    });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.data).toMatchObject({ attachments: [], attachment_errors: ['Attachment 1: bucket down'] });
    }
  });
});
