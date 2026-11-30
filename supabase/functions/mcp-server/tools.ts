// Pure tool handlers for the mcp-server edge function. No Deno APIs here:
// this module is unit-tested under Node via Vitest.

import { formatItemKey, isUuid, parseItemKey } from '../_shared/itemKey.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SupabaseLike = { from(table: string): any };

export type StorageBucketLike = {
  upload(
    path: string,
    body: Uint8Array,
    options: { contentType: string; cacheControl: string; upsert: boolean }
  ): Promise<{ data: unknown; error: { message?: string } | Error | null }>;
  getPublicUrl(path: string): { data: { publicUrl: string } };
  remove(paths: string[]): Promise<{ data: unknown; error: unknown }>;
};

export type SupabaseWithStorage = SupabaseLike & {
  storage: { from(bucket: string): StorageBucketLike };
};

export type ToolOutcome =
  | { ok: true; data: unknown }
  | { ok: false; error: string };

// Excludes submitter_email / notify_on_updates on purpose: agent-facing
// output must not contain PII even though the columns are publicly readable.
export const FEEDBACK_COLUMNS =
  'id, number, type, title, description, status, vote_count, platform, version, created_at';

function throwIfError(error: { message?: string } | Error | null): void {
  if (error) {
    throw error instanceof Error ? error : new Error(error.message ?? 'Database error');
  }
}

async function findAppBySlug(
  client: SupabaseLike,
  appSlug: string
): Promise<{ app: { id: string; name: string; slug: string; item_key: string } | null }> {
  const { data, error } = await client
    .from('apps')
    .select('id, name, slug, item_key')
    .eq('slug', appSlug)
    .maybeSingle();
  throwIfError(error);
  return { app: data };
}

const UNKNOWN_APP = (slug: string) =>
  `No app with slug '${slug}'. Use list_apps to see valid slugs.`;

const UNKNOWN_FEEDBACK = (ref: string) =>
  `No feedback item '${ref}'. Use list_feedback to find valid keys.`;

/**
 * Resolves an agent-supplied feedback reference - an item key such as
 * 'INTAKE-42' (case-insensitive, surrounding whitespace ignored) or a UUID -
 * to the feedback id and its canonical key.
 */
export async function resolveFeedbackRef(
  client: SupabaseLike,
  ref: string
): Promise<{ ok: true; id: string; key: string } | { ok: false; error: string }> {
  const trimmed = ref.trim();

  if (isUuid(trimmed)) {
    const { data: feedback, error } = await client
      .from('feedback')
      .select('id, number, app_id')
      .eq('id', trimmed)
      .maybeSingle();
    throwIfError(error);
    if (!feedback) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

    const { data: app, error: appError } = await client
      .from('apps')
      .select('id, item_key')
      .eq('id', feedback.app_id)
      .maybeSingle();
    throwIfError(appError);
    if (!app) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

    return { ok: true, id: feedback.id, key: formatItemKey(app.item_key, feedback.number) };
  }

  const parsed = parseItemKey(trimmed);
  if (!parsed) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

  const { data: app, error: appError } = await client
    .from('apps')
    .select('id, item_key')
    .eq('item_key', parsed.appKey)
    .maybeSingle();
  throwIfError(appError);
  if (!app) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

  const { data: feedback, error } = await client
    .from('feedback')
    .select('id, number, app_id')
    .eq('app_id', app.id)
    .eq('number', parsed.number)
    .maybeSingle();
  throwIfError(error);
  if (!feedback) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

  return { ok: true, id: feedback.id, key: formatItemKey(app.item_key, feedback.number) };
}

function withKey<T extends { number: number }>(appKey: string, item: T): T & { key: string } {
  return { ...item, key: formatItemKey(appKey, item.number) };
}

export async function listApps(client: SupabaseLike): Promise<ToolOutcome> {
  const { data, error } = await client
    .from('apps')
    .select('id, name, slug, item_key, description, platforms')
    .order('name');
  throwIfError(error);
  return { ok: true, data: { apps: data ?? [] } };
}

export async function listFeedback(
  client: SupabaseLike,
  appSlug: string,
  filters: { status?: string; type?: string }
): Promise<ToolOutcome> {
  const { app } = await findAppBySlug(client, appSlug);
  if (!app) return { ok: false, error: UNKNOWN_APP(appSlug) };

  let query = client
    .from('feedback')
    .select(FEEDBACK_COLUMNS)
    .eq('app_id', app.id);
  if (filters.status) query = query.eq('status', filters.status);
  if (filters.type) query = query.eq('type', filters.type);

  const { data, error } = await query.order('created_at', { ascending: false });
  throwIfError(error);
  const feedback = (data ?? []).map((item: { number: number }) => withKey(app.item_key, item));
  return { ok: true, data: { app, feedback } };
}

export async function getVersionPlan(
  client: SupabaseLike,
  appSlug: string,
  version: string
): Promise<ToolOutcome> {
  const { app } = await findAppBySlug(client, appSlug);
  if (!app) return { ok: false, error: UNKNOWN_APP(appSlug) };

  const { data: group, error } = await client
    .from('release_groups')
    .select(
      `semver, title, notes, created_at,
       release_group_platforms ( platform, version, status, released_at ),
       feedback_release_targets ( platform, feedback ( ${FEEDBACK_COLUMNS} ) )`
    )
    .eq('app_id', app.id)
    .eq('semver', version)
    .maybeSingle();
  throwIfError(error);

  if (!group) {
    const { data: available, error: availableError } = await client
      .from('release_groups')
      .select('semver')
      .eq('app_id', app.id)
      .order('created_at', { ascending: false });
    throwIfError(availableError);
    const semvers = (available ?? []).map((row: { semver: string }) => row.semver);
    const hint = semvers.length > 0
      ? `Available versions: ${semvers.join(', ')}.`
      : 'This app has no releases yet.';
    return {
      ok: false,
      error: `No release '${version}' for app '${appSlug}'. ${hint}`,
    };
  }

  // One feedback item can target several platforms; dedupe by feedback id
  // and collect the platforms instead of repeating the item.
  const itemsById = new Map<string, Record<string, unknown> & { target_platforms: string[] }>();
  for (const target of group.feedback_release_targets ?? []) {
    if (!target.feedback) continue;
    const existing = itemsById.get(target.feedback.id);
    if (existing) {
      existing.target_platforms.push(target.platform);
    } else {
      itemsById.set(target.feedback.id, {
        ...withKey(app.item_key, target.feedback),
        target_platforms: [target.platform],
      });
    }
  }

  return {
    ok: true,
    data: {
      app,
      release: {
        semver: group.semver,
        title: group.title,
        notes: group.notes,
        created_at: group.created_at,
      },
      platforms: group.release_group_platforms ?? [],
      items: Array.from(itemsById.values()),
    },
  };
}

export async function getFeedback(
  client: SupabaseLike,
  ref: string
): Promise<ToolOutcome> {
  const item = await resolveFeedbackRef(client, ref);
  if (!item.ok) return item;
  const feedbackId = item.id;

  const { data: feedback, error } = await client
    .from('feedback')
    .select(FEEDBACK_COLUMNS)
    .eq('id', feedbackId)
    .maybeSingle();
  throwIfError(error);
  if (!feedback) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

  const { data: comments, error: commentsError } = await client
    .from('comments')
    .select('id, content, is_admin, created_at')
    .eq('feedback_id', feedbackId)
    .order('created_at', { ascending: true });
  throwIfError(commentsError);

  const { data: attachments, error: attachmentsError } = await client
    .from('feedback_attachments')
    .select('image_url')
    .eq('feedback_id', feedbackId);
  throwIfError(attachmentsError);

  return {
    ok: true,
    data: {
      feedback: { ...feedback, key: item.key },
      comments: comments ?? [],
      attachments: (attachments ?? []).map((row: { image_url: string }) => row.image_url),
    },
  };
}

export type NotificationSender = (payload: unknown) => Promise<void>;

export async function updateStatus(
  serviceClient: SupabaseLike,
  ref: string,
  status: string,
  notify: NotificationSender
): Promise<ToolOutcome> {
  const item = await resolveFeedbackRef(serviceClient, ref);
  if (!item.ok) return item;
  const feedbackId = item.id;

  const { data: updated, error } = await serviceClient
    .from('feedback')
    .update({ status })
    .eq('id', feedbackId)
    .select(`${FEEDBACK_COLUMNS}, app_id, submitter_email, notify_on_updates`)
    .maybeSingle();
  throwIfError(error);
  if (!updated) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

  let notified = false;
  if (updated.submitter_email && updated.notify_on_updates) {
    const { data: app, error: appError } = await serviceClient
      .from('apps')
      .select('id, name, slug, item_key')
      .eq('id', updated.app_id)
      .maybeSingle();
    throwIfError(appError);
    if (app) {
      try {
        await notify({
          type: 'status_change',
          feedback: {
            id: updated.id,
            number: updated.number,
            type: updated.type,
            title: updated.title,
            status: updated.status,
            submitter_email: updated.submitter_email,
            notify_on_updates: updated.notify_on_updates,
          },
          appName: app.name,
          appSlug: app.slug,
          appKey: app.item_key,
        });
        notified = true;
      } catch (_err) {
        // Best effort: the status change already succeeded.
        notified = false;
      }
    }
  }

  const { app_id: _appId, submitter_email: _email, notify_on_updates: _optIn, ...publicFields } = updated;
  return { ok: true, data: { feedback: { ...publicFields, key: item.key }, notified } };
}

const MAX_COMMENT_LENGTH = 5000;

export async function addComment(
  serviceClient: SupabaseLike,
  ref: string,
  content: string,
  notify: NotificationSender
): Promise<ToolOutcome> {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Comment content must not be empty.' };
  }
  if (trimmed.length > MAX_COMMENT_LENGTH) {
    return { ok: false, error: `Comment too long (max ${MAX_COMMENT_LENGTH} characters).` };
  }

  const item = await resolveFeedbackRef(serviceClient, ref);
  if (!item.ok) return item;
  const feedbackId = item.id;

  const { data: feedback, error: feedbackError } = await serviceClient
    .from('feedback')
    .select('id, number, type, title, submitter_email, notify_on_updates, app_id')
    .eq('id', feedbackId)
    .maybeSingle();
  throwIfError(feedbackError);
  if (!feedback) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

  const { data: created, error: insertError } = await serviceClient
    .from('comments')
    .insert({ feedback_id: feedbackId, content: trimmed, is_admin: true })
    .select('id, content, is_admin, created_at')
    .maybeSingle();
  throwIfError(insertError);

  const { data: app, error: appError } = await serviceClient
    .from('apps')
    .select('id, name, slug, item_key')
    .eq('id', feedback.app_id)
    .maybeSingle();
  throwIfError(appError);

  const payloads: unknown[] = [];
  if (app && feedback.submitter_email && feedback.notify_on_updates) {
    payloads.push({
      type: 'admin_comment',
      feedback: {
        id: feedback.id,
        number: feedback.number,
        type: feedback.type,
        title: feedback.title,
        submitter_email: feedback.submitter_email,
        notify_on_updates: feedback.notify_on_updates,
      },
      appName: app.name,
      appSlug: app.slug,
      appKey: app.item_key,
      comment: trimmed,
    });
  }

  if (app) {
    const { data: userComments, error: commentersError } = await serviceClient
      .from('comments')
      .select('commenter_email')
      .eq('feedback_id', feedbackId)
      .eq('is_admin', false)
      .eq('notify_on_reply', true)
      .not('commenter_email', 'is', null);
    throwIfError(commentersError);

    const uniqueEmails = [...new Set(
      (userComments ?? [])
        .map((row: { commenter_email: string | null }) => row.commenter_email)
        .filter((email: string | null): email is string =>
          email !== null && email !== feedback.submitter_email
        )
    )];
    for (const email of uniqueEmails) {
      payloads.push({
        type: 'admin_reply_to_comment',
        feedback: { id: feedback.id, number: feedback.number, type: feedback.type, title: feedback.title },
        appName: app.name,
        appSlug: app.slug,
        appKey: app.item_key,
        comment: trimmed,
        commenterEmail: email,
      });
    }
  }

  let notificationsSent = 0;
  for (const payload of payloads) {
    try {
      await notify(payload);
      notificationsSent += 1;
    } catch (_err) {
      // Best effort: the comment already exists.
    }
  }

  return { ok: true, data: { comment: created, notifications_sent: notificationsSent } };
}

const ALL_PLATFORMS = 'all';

/**
 * Which platform targets a version assignment creates when the caller does not say.
 * Mirrors how the admin UI is used in practice: a feature ships on every platform
 * the app has, a bug ships on the platform it was reported for.
 */
export function resolveTargetPlatforms(input: {
  requested?: string[];
  type: string;
  platform: string | null;
  appPlatforms: string[];
}): { ok: true; platforms: string[] } | { ok: false; error: string } {
  const allowed = [...input.appPlatforms, ALL_PLATFORMS];
  const requested = (input.requested ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  if (requested.length > 0) {
    const unknown = requested.filter((p) => !allowed.includes(p));
    if (unknown.length > 0) {
      return {
        ok: false,
        error: `Unknown platform(s) ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`,
      };
    }
    return { ok: true, platforms: Array.from(new Set(requested)) };
  }
  if (input.type === 'bug' && input.platform && allowed.includes(input.platform)) {
    return { ok: true, platforms: [input.platform] };
  }
  return { ok: true, platforms: input.appPlatforms.length > 0 ? [...input.appPlatforms] : [ALL_PLATFORMS] };
}

/**
 * Assigns a feedback item to a release, the way the admin UI's release picker does
 * (useReleases.assignFeedbackRelease): one feedback_release_targets row per platform,
 * the release_group_platforms row kept (published state preserved), and the legacy
 * feedback.version column mirrored. The release must already exist - an agent typo must
 * not create a stray release the way the UI's upsert would. No e-mail: the UI sends none
 * for a version change either.
 */
export async function setVersion(
  serviceClient: SupabaseLike,
  ref: string,
  version: string,
  platforms?: string[]
): Promise<ToolOutcome> {
  const semver = version.trim();
  if (semver.length === 0) {
    return { ok: false, error: 'Version must not be empty.' };
  }

  const item = await resolveFeedbackRef(serviceClient, ref);
  if (!item.ok) return item;
  const feedbackId = item.id;

  const { data: feedback, error: feedbackError } = await serviceClient
    .from('feedback')
    .select('id, type, platform, app_id')
    .eq('id', feedbackId)
    .maybeSingle();
  throwIfError(feedbackError);
  if (!feedback) return { ok: false, error: UNKNOWN_FEEDBACK(ref) };

  const { data: app, error: appError } = await serviceClient
    .from('apps')
    .select('id, name, slug, platforms')
    .eq('id', feedback.app_id)
    .maybeSingle();
  throwIfError(appError);
  const appPlatforms: string[] = app?.platforms ?? [];

  const { data: group, error: groupError } = await serviceClient
    .from('release_groups')
    .select('id, semver')
    .eq('app_id', feedback.app_id)
    .eq('semver', semver)
    .maybeSingle();
  throwIfError(groupError);
  if (!group) {
    const { data: available, error: availableError } = await serviceClient
      .from('release_groups')
      .select('semver')
      .eq('app_id', feedback.app_id)
      .order('created_at', { ascending: false });
    throwIfError(availableError);
    const semvers = (available ?? []).map((row: { semver: string }) => row.semver);
    const hint = semvers.length > 0
      ? `Available versions: ${semvers.join(', ')}. Create a new release with create_release.`
      : 'This app has no releases yet. Create one with create_release first.';
    return { ok: false, error: `No release '${semver}' for this app. ${hint}` };
  }

  const resolved = resolveTargetPlatforms({
    requested: platforms,
    type: feedback.type,
    platform: feedback.platform,
    appPlatforms,
  });
  if (!resolved.ok) return resolved;

  for (const platform of resolved.platforms) {
    // Preserve published metadata for an existing platform row.
    const { data: existingPlatform, error: existingError } = await serviceClient
      .from('release_group_platforms')
      .select('status, released_at')
      .eq('release_group_id', group.id)
      .eq('platform', platform)
      .maybeSingle();
    throwIfError(existingError);

    const { error: platformError } = await serviceClient
      .from('release_group_platforms')
      .upsert(
        {
          release_group_id: group.id,
          platform,
          version: semver,
          status: existingPlatform?.status ?? 'planned',
          released_at: existingPlatform?.released_at ?? null,
        },
        { onConflict: 'release_group_id,platform' }
      );
    throwIfError(platformError);

    // An "all" target replaces per-platform ones, a per-platform target replaces "all".
    let removal = serviceClient
      .from('feedback_release_targets')
      .delete()
      .eq('feedback_id', feedbackId);
    if (platform !== ALL_PLATFORMS) {
      removal = removal.or(`platform.eq.${platform},platform.eq.${ALL_PLATFORMS}`);
    }
    const { error: removalError } = await removal;
    throwIfError(removalError);

    const { error: targetError } = await serviceClient
      .from('feedback_release_targets')
      .upsert(
        { feedback_id: feedbackId, release_group_id: group.id, platform },
        { onConflict: 'feedback_id,release_group_id,platform' }
      );
    throwIfError(targetError);
  }

  const { data: updated, error: updateError } = await serviceClient
    .from('feedback')
    .update({ version: semver })
    .eq('id', feedbackId)
    .select(FEEDBACK_COLUMNS)
    .maybeSingle();
  throwIfError(updateError);

  return {
    ok: true,
    data: {
      feedback: updated ? { ...updated, key: item.key } : updated,
      release: { semver: group.semver },
      target_platforms: resolved.platforms,
    },
  };
}

const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 10000;

/**
 * Files a new bug or feature request as the admin. Unlike a public submission
 * it records no vote and no submitter e-mail, and sends no new-feedback mail:
 * the admin is the one filing it. The per-app number is assigned by the
 * feedback_assign_number trigger.
 */
export async function createFeedback(
  serviceClient: SupabaseLike | SupabaseWithStorage,
  input: {
    app: string;
    type: string;
    title: string;
    description: string;
    platform?: string;
    status?: string;
    attachments?: AttachmentInput[];
  }
): Promise<ToolOutcome> {
  const title = input.title.trim();
  const description = input.description.trim();
  if (title.length === 0) return { ok: false, error: 'Title must not be empty.' };
  if (title.length > MAX_TITLE_LENGTH) {
    return { ok: false, error: `Title too long (max ${MAX_TITLE_LENGTH} characters).` };
  }
  if (description.length === 0) return { ok: false, error: 'Description must not be empty.' };
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return { ok: false, error: `Description too long (max ${MAX_DESCRIPTION_LENGTH} characters).` };
  }

  // Validate every image before anything is written.
  const attachmentInputs = input.attachments ?? [];
  if (attachmentInputs.length > MAX_ATTACHMENTS_PER_FEEDBACK) {
    return { ok: false, error: `Too many attachments (max ${MAX_ATTACHMENTS_PER_FEEDBACK}).` };
  }
  const images: DecodedImage[] = [];
  for (const [index, attachment] of attachmentInputs.entries()) {
    const decoded = decodeImage(attachment);
    if (!decoded.ok) return { ok: false, error: `Attachment ${index + 1}: ${decoded.error}` };
    images.push(decoded.image);
  }

  const { data: app, error: appError } = await serviceClient
    .from('apps')
    .select('id, name, slug, item_key, platforms')
    .eq('slug', input.app)
    .maybeSingle();
  throwIfError(appError);
  if (!app) return { ok: false, error: UNKNOWN_APP(input.app) };

  // Mirrors validate_feedback_platform: a bug needs one of the app's
  // platforms, a feature has none.
  let platform: string | null = null;
  if (input.type === 'bug') {
    const appPlatforms: string[] = app.platforms ?? [];
    const requested = input.platform?.trim();
    if (requested) {
      if (!appPlatforms.includes(requested)) {
        return { ok: false, error: `Unknown platform '${requested}'. Allowed: ${appPlatforms.join(', ')}.` };
      }
      platform = requested;
    } else if (appPlatforms.length === 1) {
      platform = appPlatforms[0];
    } else {
      return { ok: false, error: `A bug needs a platform. Allowed: ${appPlatforms.join(', ')}.` };
    }
  }

  const { data: created, error: insertError } = await serviceClient
    .from('feedback')
    .insert({
      app_id: app.id,
      type: input.type,
      title,
      description,
      platform,
      status: input.status ?? 'open',
      vote_count: 0,
      submitter_email: null,
      notify_on_updates: false,
    })
    .select(FEEDBACK_COLUMNS)
    .maybeSingle();
  throwIfError(insertError);
  if (!created) return { ok: false, error: 'The feedback item was not created.' };

  if (images.length === 0) {
    return { ok: true, data: { feedback: withKey(app.item_key, created) } };
  }

  // Like the web form: the item exists even if an upload fails; report it.
  const attachments: string[] = [];
  const attachmentErrors: string[] = [];
  for (const [index, image] of images.entries()) {
    try {
      const stored = await storeAttachment(serviceClient as SupabaseWithStorage, created.id, index, image);
      attachments.push(stored.image_url);
    } catch (err) {
      attachmentErrors.push(`Attachment ${index + 1}: ${err instanceof Error ? err.message : 'upload failed'}`);
    }
  }

  return {
    ok: true,
    data: {
      feedback: withKey(app.item_key, created),
      attachments,
      ...(attachmentErrors.length > 0 ? { attachment_errors: attachmentErrors } : {}),
    },
  };
}

// MAJOR.MINOR.PATCH with optional pre-release and build metadata (semver.org).
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const UNIQUE_VIOLATION = '23505';

/**
 * Creates a new planned release for an app, exactly as the admin UI does when a
 * version is first entered in the release picker (useReleases.assignFeedbackRelease):
 * one release_groups row (app_id, semver; no title/notes - the UI has no fields for
 * them), plus the default release_group_platforms row the
 * seed_release_group_platform_defaults trigger adds ('all' for a multi-platform app,
 * the only platform otherwise). Each extra platform named in 'platforms' gets its own
 * planned row, like picking that platform in the UI. Every row is 'planned' with no
 * released_at; nothing is ever marked released here. An existing version is refused
 * without any write. No e-mail.
 */
export async function createRelease(
  serviceClient: SupabaseLike,
  input: { app: string; version: string; platforms?: string[] }
): Promise<ToolOutcome> {
  const semver = input.version.trim();
  if (!SEMVER_PATTERN.test(semver)) {
    return {
      ok: false,
      error: `Invalid version '${input.version}'. Use semver MAJOR.MINOR.PATCH, e.g. '2.8.3' (no 'v' prefix).`,
    };
  }

  const { data: app, error: appError } = await serviceClient
    .from('apps')
    .select('id, name, slug, item_key, platforms')
    .eq('slug', input.app)
    .maybeSingle();
  throwIfError(appError);
  if (!app) return { ok: false, error: UNKNOWN_APP(input.app) };

  // Mirrors validate_release_group_platform: an app needs platforms, and 'all'
  // is only valid for an app with more than one.
  const appPlatforms: string[] = app.platforms ?? [];
  if (appPlatforms.length === 0) {
    return { ok: false, error: `App '${input.app}' has no platforms configured; a release needs at least one.` };
  }
  const defaultPlatform = appPlatforms.length > 1 ? ALL_PLATFORMS : appPlatforms[0];
  const allowed = appPlatforms.length > 1 ? [ALL_PLATFORMS, ...appPlatforms] : [...appPlatforms];
  const requested = (input.platforms ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  const unknown = requested.filter((p) => !allowed.includes(p));
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `Unknown platform(s) ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}.`,
    };
  }

  const duplicate = () => ({
    ok: false as const,
    error: `Release '${semver}' already exists for app '${input.app}'. Use get_version_plan to inspect it or set_version to assign items to it.`,
  });

  const { data: existing, error: existingError } = await serviceClient
    .from('release_groups')
    .select('id')
    .eq('app_id', app.id)
    .eq('semver', semver)
    .maybeSingle();
  throwIfError(existingError);
  if (existing) return duplicate();

  const { data: group, error: insertError } = await serviceClient
    .from('release_groups')
    .insert({ app_id: app.id, semver })
    .select('id, semver, title, notes, created_at')
    .maybeSingle();
  if (insertError && (insertError as { code?: string }).code === UNIQUE_VIOLATION) {
    // Lost a race with a concurrent create: the row is someone else's, leave it alone.
    return duplicate();
  }
  throwIfError(insertError);
  if (!group) return { ok: false, error: 'The release was not created.' };

  // The trigger already seeds the default row; writing it again with
  // ignoreDuplicates (ON CONFLICT DO NOTHING) only guarantees it exists.
  const platformRows = Array.from(new Set([defaultPlatform, ...requested]));
  for (const platform of platformRows) {
    const { error: platformError } = await serviceClient
      .from('release_group_platforms')
      .upsert(
        { release_group_id: group.id, platform, version: semver, status: 'planned', released_at: null },
        { onConflict: 'release_group_id,platform', ignoreDuplicates: true }
      );
    throwIfError(platformError);
  }

  const { data: platforms, error: platformsError } = await serviceClient
    .from('release_group_platforms')
    .select('platform, version, status, released_at')
    .eq('release_group_id', group.id)
    .order('platform');
  throwIfError(platformsError);

  return {
    ok: true,
    data: {
      app: { id: app.id, name: app.name, slug: app.slug, item_key: app.item_key },
      release: {
        semver: group.semver,
        title: group.title,
        notes: group.notes,
        created_at: group.created_at,
      },
      platforms: platforms ?? [],
    },
  };
}

export const ATTACHMENT_BUCKET = 'feedback-attachments';
// Same limits as the web submission form (CreateFeedbackDialog): 5 images, 5 MB each.
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_FEEDBACK = 5;

const IMAGE_TYPES: Record<string, { ext: string; matches: (b: Uint8Array) => boolean }> = {
  'image/png': {
    ext: 'png',
    matches: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  },
  'image/jpeg': {
    ext: 'jpg',
    matches: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  'image/gif': {
    ext: 'gif',
    matches: (b) => b.length >= 6 && String.fromCharCode(b[0], b[1], b[2], b[3]) === 'GIF8',
  },
  'image/webp': {
    ext: 'webp',
    matches: (b) =>
      b.length >= 12 &&
      String.fromCharCode(b[0], b[1], b[2], b[3]) === 'RIFF' &&
      String.fromCharCode(b[8], b[9], b[10], b[11]) === 'WEBP',
  },
};

export type AttachmentInput = { data: string; content_type: string };
type DecodedImage = { bytes: Uint8Array; contentType: string; ext: string };

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Validates and decodes an agent-supplied image: base64 (a data: URL prefix is
 * accepted), PNG/JPEG/WebP/GIF only, content checked against the declared type,
 * at most MAX_ATTACHMENT_BYTES.
 */
export function decodeImage(
  input: AttachmentInput
): { ok: true; image: DecodedImage } | { ok: false; error: string } {
  const allowedTypes = Object.keys(IMAGE_TYPES).join(', ');
  const contentType = input.content_type.trim().toLowerCase();
  const kind = IMAGE_TYPES[contentType];
  if (!kind) return { ok: false, error: `Unsupported content type '${input.content_type}'. Allowed: ${allowedTypes}.` };

  let payload = input.data.trim();
  const dataUrl = /^data:([^;,]+);base64,/i.exec(payload);
  if (dataUrl) {
    if (dataUrl[1].toLowerCase() !== contentType) {
      return { ok: false, error: `Data URL type '${dataUrl[1]}' does not match content type '${contentType}'.` };
    }
    payload = payload.slice(dataUrl[0].length);
  }
  payload = payload.replace(/\s+/g, '');
  if (payload.length === 0) return { ok: false, error: 'Image data must not be empty.' };
  if (payload.length % 4 !== 0 || !BASE64_PATTERN.test(payload)) {
    return { ok: false, error: 'Image data is not valid base64.' };
  }
  // Reject before decoding anything oversized.
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  const byteLength = (payload.length / 4) * 3 - padding;
  if (byteLength > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: `Image too large (${byteLength} bytes, max ${MAX_ATTACHMENT_BYTES} bytes = 5 MB).` };
  }

  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  if (!kind.matches(bytes)) {
    return { ok: false, error: `Image data is not a ${contentType} file.` };
  }
  return { ok: true, image: { bytes, contentType, ext: kind.ext } };
}

/**
 * Uploads to the same bucket and path scheme as the web form
 * (screenshots/<feedbackId>-<n>-<timestamp>.<ext>) and records the
 * feedback_attachments row with the public URL. Removes the file again if the
 * row cannot be written.
 */
async function storeAttachment(
  serviceClient: SupabaseWithStorage,
  feedbackId: string,
  index: number,
  image: DecodedImage
): Promise<{ id: string; image_url: string; created_at: string }> {
  const bucket = serviceClient.storage.from(ATTACHMENT_BUCKET);
  const path = `screenshots/${feedbackId}-${index}-${Date.now()}.${image.ext}`;

  const { error: uploadError } = await bucket.upload(path, image.bytes, {
    contentType: image.contentType,
    cacheControl: '3600',
    upsert: false,
  });
  throwIfError(uploadError);

  const { data: urlData } = bucket.getPublicUrl(path);

  const { data: row, error: insertError } = await serviceClient
    .from('feedback_attachments')
    .insert({ feedback_id: feedbackId, image_url: urlData.publicUrl })
    .select('id, image_url, created_at')
    .maybeSingle();
  if (insertError || !row) {
    try {
      await bucket.remove([path]);
    } catch (_err) {
      // Best effort cleanup.
    }
    throwIfError(insertError);
    throw new Error('The attachment row was not created.');
  }
  return row;
}

/**
 * Attaches one image to an existing feedback item, the way the web form stores
 * screenshots. No e-mail. Returns the public URL; get_feedback lists it.
 */
export async function addAttachment(
  serviceClient: SupabaseWithStorage,
  ref: string,
  input: AttachmentInput
): Promise<ToolOutcome> {
  const decoded = decodeImage(input);
  if (!decoded.ok) return decoded;

  const item = await resolveFeedbackRef(serviceClient, ref);
  if (!item.ok) return item;

  // The existing count numbers the file like the form's per-upload index.
  const { data: existing, error: existingError } = await serviceClient
    .from('feedback_attachments')
    .select('id')
    .eq('feedback_id', item.id);
  throwIfError(existingError);

  const attachment = await storeAttachment(serviceClient, item.id, (existing ?? []).length, decoded.image);
  return { ok: true, data: { feedback: { id: item.id, key: item.key }, attachment } };
}
