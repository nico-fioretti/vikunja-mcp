/**
 * Shared loader for cross-project task listing.
 *
 * Vikunja's dedicated "all tasks" endpoint (client.tasks.getAllTasks ->
 * GET /tasks/all) returns HTTP 400 "Invalid model provided" on some servers
 * (reproduced on v2.3.0), so it cannot be relied on for cross-project listing.
 * This aggregates GET /projects/{id}/tasks across every project the user can
 * access, which is consistently available. A project that fails individually
 * is skipped rather than failing the whole listing.
 *
 * The same aggregation serves both filtering strategies: pass plain pagination
 * params for client-side filtering, or params that include `filter` to have
 * Vikunja filter each project server-side.
 */

import type { VikunjaClient, Task, GetTasksParams } from 'node-vikunja';
import { logger } from '../logger';

export async function loadTasksAcrossProjects(
  client: VikunjaClient,
  params: GetTasksParams,
): Promise<Task[]> {
  const projects = await client.projects.getProjects({ per_page: 1000 });

  const perProject = await Promise.all(
    projects.map(async (project): Promise<Task[]> => {
      const projectId = project.id;
      // Skip pseudo-projects (Favorites and saved filters use negative ids)
      // to avoid duplicate tasks.
      if (typeof projectId !== 'number' || projectId <= 0) {
        return [];
      }
      try {
        return await client.tasks.getProjectTasks(projectId, params);
      } catch (error) {
        logger.warn('Skipping a project that failed during all-projects task aggregation', {
          projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    }),
  );

  return perProject.flat();
}
