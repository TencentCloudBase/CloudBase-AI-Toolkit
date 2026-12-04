const path = require('path');
const webpack = require('webpack');
const { merge } = require('webpack-merge');
const TerserPlugin = require('terser-webpack-plugin');
const createBaseConfig = require('./base.config.cjs');
const createMinimalExternals = require('./minimal-externals.cjs');

/**
 * CLI bundle. CJS only; the bin entry is dist/cli.cjs.
 */
function createCLIConfigs() {
  const baseConfig = createBaseConfig();

  const cliPlugins = [
    new webpack.BannerPlugin({
      banner: '#!/usr/bin/env node',
      raw: true,
      entryOnly: true
    }),
    new webpack.DefinePlugin({
      // Keep import.meta.url as a runtime filename, not a compile-time absolute path.
      "import.meta.url": "('file://' + __filename)",
    }),
  ];

  // CJS CLI bundle.
  const cjsConfig = merge(baseConfig, {
    name: 'cli-bundle-cjs',
    entry: './src/cli.ts',
    output: {
      path: path.resolve(__dirname, '../dist'),
      filename: 'cli.cjs',
      library: {
        type: 'commonjs2'
      }
    },
    externals: createMinimalExternals('commonjs'),
    // webpack-merge already concatenates baseConfig.plugins. Spreading them
    // again duplicated ForkTsCheckerWebpackPlugin (and the other base plugins)
    // and spawned an extra multi-gigabyte checker process for the CLI target.
    plugins: cliPlugins,
    optimization: {
      minimize: true,
      minimizer: [
        new TerserPlugin({
          terserOptions: {
            compress: {
              drop_console: false, // CLI output uses console.
              drop_debugger: true,
              pure_funcs: ['console.debug'], // Drop debug logs.
              passes: 2,
              unsafe: false,
              unsafe_comps: false,
              unsafe_math: false,
              unsafe_methods: false,
              unsafe_proto: false,
              unsafe_regexp: false,
              unsafe_undefined: false,
              dead_code: true,
              unused: true,
              collapse_vars: true,
              reduce_vars: true,
              inline: true,
              reduce_funcs: true,
              keep_classnames: false,
              keep_fnames: false
            },
            format: {
              comments: false,
              ascii_only: false,
              beautify: false,
              ecma: 2020,
              safari10: false
            },
            mangle: {
              toplevel: true,
              properties: false, // Do not mangle property names.
              keep_classnames: false,
              keep_fnames: false
            }
          },
          extractComments: false
        })
      ]
    }
  });

  return [cjsConfig];
}

module.exports = createCLIConfigs; 