// Loaded with --import by tests/web.test.ts: the mongodb package cannot be found, as in an application without it.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== 'mongodb') return nextResolve(specifier, context);
    const error = new Error(`Cannot find package 'mongodb' imported from ${context.parentURL}`);
    error.code = 'ERR_MODULE_NOT_FOUND';
    throw error;
  },
});
