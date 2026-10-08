import type { FastifyPluginAsync } from 'fastify';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { helpPageHtml, isHelpName } from '../help.js';

/**
 * `GET /help/:name`: a shipped help file, rendered, read-only.
 *
 * This is where a citation from the help source links to (`sitemind:help/x`
 * becomes `/help/x` in the browser). Public like the help itself: it has no
 * roles, and these are the app's own files, not anybody's content. Only a
 * name that `isHelpName` accepts is ever joined to the directory, so `..` or a
 * slash cannot reach another file.
 */
export function helpRoutes(dir: string): FastifyPluginAsync {
  return async (app) => {
    app.get('/help/:name', async (req, reply) => {
      const { name } = req.params as { name?: unknown };
      if (!isHelpName(name)) return reply.code(404).send({ message: 'No such help page.' });
      let body: string;
      try {
        body = await readFile(join(dir, `${name}.md`), 'utf8');
      } catch {
        return reply.code(404).send({ message: 'No such help page.' });
      }
      return reply.type('text/html; charset=utf-8').send(helpPageHtml(body));
    });
  };
}
