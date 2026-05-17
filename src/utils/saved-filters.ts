/**
 * Direct REST helper for Vikunja saved filters.
 *
 * node-vikunja (0.4.0) does not implement the saved-filter endpoints, so the
 * filters tool used to keep filters in a per-process in-memory map. That map
 * never reached Vikunja and was discarded between requests (the deployed
 * stack runs a stateless gateway that spawns a fresh process per request),
 * so `create` returned a synthetic id and `list`/`get` never found anything.
 * These functions call the Vikunja REST API directly so saved filters live
 * in Vikunja itself.
 *
 * Vikunja exposes saved filters as pseudo-projects with negative ids: a saved
 * filter `f` is also reachable as a project with id `-f.id - 1`. There is no
 * `GET /filters` collection endpoint (it answers 405), so listing goes through
 * `GET /projects` and maps the negative-id entries back to filter ids.
 */

import type { AuthManager } from '../auth/AuthManager';
import { MCPError, ErrorCode } from '../types';
import { vikunjaRestRequest } from './vikunja-rest';

/**
 * A saved filter as returned by the Vikunja REST API.
 *
 * `filters` is Vikunja's TaskCollection object; only its `filter` query
 * string is meaningful to this MCP server.
 */
export interface VikunjaSavedFilter {
  id: number;
  title: string;
  description: string;
  filters: {
    filter: string;
    filter_include_nulls?: boolean;
    [key: string]: unknown;
  };
  is_favorite: boolean;
  created: string;
  updated: string;
}

/** Changes accepted when updating a saved filter; every field is optional. */
export interface SavedFilterChanges {
  title?: string;
  description?: string;
  filter?: string;
  isFavorite?: boolean;
}

/**
 * Converts a saved filter id to the negative pseudo-project id Vikunja uses
 * to expose that filter as a project (e.g. for listing its tasks).
 */
export function savedFilterIdToProjectId(filterId: number): number {
  return -filterId - 1;
}

/** Inverse of {@link savedFilterIdToProjectId}. */
export function projectIdToSavedFilterId(projectId: number): number {
  return -projectId - 1;
}

/**
 * Parses a saved filter id coming from MCP tool arguments (always a string).
 *
 * Vikunja saved filters use positive autoincrement integer ids. A non-integer
 * value — notably the UUIDs the old in-memory storage handed out — is rejected
 * with a clear message instead of silently producing a "not found".
 */
export function parseSavedFilterId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) {
    throw new MCPError(
      ErrorCode.VALIDATION_ERROR,
      `Invalid saved filter id "${raw}": Vikunja saved filters use positive integer ids`,
    );
  }
  return id;
}

/**
 * Maps a transport error to a clean NOT_FOUND when Vikunja answered HTTP 404,
 * leaving any other error untouched.
 */
function asNotFoundWhen404(error: unknown, id: number): unknown {
  if (error instanceof MCPError && error.message.includes('HTTP 404')) {
    return new MCPError(ErrorCode.NOT_FOUND, `Saved filter ${id} not found`);
  }
  return error;
}

/**
 * Creates a saved filter in Vikunja.
 *
 * @returns The created saved filter, including its integer id.
 */
export async function createSavedFilter(
  authManager: AuthManager,
  input: { title: string; description?: string; filter: string; isFavorite?: boolean },
): Promise<VikunjaSavedFilter> {
  // Vikunja creates saved filters with PUT /filters (POST is the update verb).
  return vikunjaRestRequest<VikunjaSavedFilter>(authManager, 'PUT', '/filters', {
    title: input.title,
    description: input.description ?? '',
    is_favorite: input.isFavorite ?? false,
    filters: { filter: input.filter, filter_include_nulls: false },
  });
}

/**
 * Fetches one saved filter by id.
 *
 * @throws MCPError NOT_FOUND when the filter does not exist.
 */
export async function getSavedFilter(
  authManager: AuthManager,
  id: number,
): Promise<VikunjaSavedFilter> {
  try {
    return await vikunjaRestRequest<VikunjaSavedFilter>(authManager, 'GET', `/filters/${id}`);
  } catch (error) {
    throw asNotFoundWhen404(error, id);
  }
}

/**
 * Lists every saved filter visible to the authenticated user.
 *
 * Vikunja has no list-all endpoint for filters; they surface as pseudo-projects
 * with id <= -2 in `GET /projects` (id -1 is the Favorites pseudo-project, not
 * a saved filter). Each id is then resolved to the full filter. A filter that
 * disappears between the two calls is skipped rather than failing the listing.
 */
export async function listSavedFilters(
  authManager: AuthManager,
): Promise<VikunjaSavedFilter[]> {
  const projects = await vikunjaRestRequest<Array<{ id: number }>>(
    authManager,
    'GET',
    '/projects',
  );
  if (!Array.isArray(projects)) {
    return [];
  }

  const filterIds = projects
    .filter((project) => typeof project.id === 'number' && project.id <= -2)
    .map((project) => projectIdToSavedFilterId(project.id));

  const settled = await Promise.allSettled(
    filterIds.map((filterId) => getSavedFilter(authManager, filterId)),
  );

  return settled
    .filter(
      (result): result is PromiseFulfilledResult<VikunjaSavedFilter> =>
        result.status === 'fulfilled',
    )
    .map((result) => result.value)
    .sort((a, b) => b.id - a.id);
}

/**
 * Updates a saved filter.
 *
 * Vikunja's update replaces the stored record, so this reads the current
 * filter and merges the requested changes before writing — omitted fields keep
 * their existing value. `created` is immutable; the value from the pre-update
 * read is kept because Vikunja's update response returns a zero-date sentinel
 * for it.
 *
 * @throws MCPError NOT_FOUND when the filter does not exist.
 */
export async function updateSavedFilter(
  authManager: AuthManager,
  id: number,
  changes: SavedFilterChanges,
): Promise<VikunjaSavedFilter> {
  const current = await getSavedFilter(authManager, id);
  const merged = {
    id,
    title: changes.title ?? current.title,
    description: changes.description ?? current.description,
    is_favorite: changes.isFavorite ?? current.is_favorite,
    filters: {
      ...current.filters,
      filter: changes.filter ?? current.filters.filter,
    },
  };

  const updated = await vikunjaRestRequest<VikunjaSavedFilter>(
    authManager,
    'POST',
    `/filters/${id}`,
    merged,
  );
  return { ...updated, created: current.created };
}

/**
 * Deletes a saved filter.
 *
 * @throws MCPError NOT_FOUND when the filter does not exist.
 */
export async function deleteSavedFilter(authManager: AuthManager, id: number): Promise<void> {
  try {
    await vikunjaRestRequest(authManager, 'DELETE', `/filters/${id}`);
  } catch (error) {
    throw asNotFoundWhen404(error, id);
  }
}

/**
 * Resolves a saved filter id (as passed to task-listing tools) to its filter
 * query string, so a `filterId` argument can be applied like an inline filter.
 *
 * @throws MCPError VALIDATION_ERROR for a malformed id, NOT_FOUND when missing.
 */
export async function resolveSavedFilterExpression(
  authManager: AuthManager,
  filterId: string,
): Promise<string> {
  const filter = await getSavedFilter(authManager, parseSavedFilterId(filterId));
  return filter.filters?.filter ?? '';
}
