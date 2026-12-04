const webpack = require('webpack');

/**
 * Shared webpack settings for every bundle target.
 */
function createBaseConfig() {
  return {
    mode: 'production',
    target: 'node',
    node: {
      __dirname: false,
      __filename: false,
    },
    resolve: {
      extensions: ['.ts', '.js'],
      extensionAlias: {
        // TypeScript ESM imports use .js specifiers that must resolve to .ts sources.
        '.js': ['.ts', '.js'],
      },
      fallback: {
        // Node does not need these browser polyfills.
        "buffer": false,
        "process": false,
      }
    },
    module: {
      rules: [
        {
          test: /\.ts$/,
          use: [
            {
              loader: 'ts-loader',
              options: {
                transpileOnly: true, // Typecheck runs once in build:types (tsc), not inside webpack.
                configFile: 'tsconfig.json'
              }
            }
          ],
          exclude: /node_modules/
        }
      ]
    },
    plugins: [
      // Skip native modules that cannot be bundled.
      new webpack.IgnorePlugin({
        resourceRegExp: /^(fsevents|@swc\/core.*)$/,
      }),
      // Skip @aws-sdk/client-s3; storage uses its own client path.
      new webpack.IgnorePlugin({
        resourceRegExp: /^@aws-sdk\/client-s3$/,
      }),
      // Build-time globals.
      new webpack.DefinePlugin({
        __MCP_VERSION__: JSON.stringify(require('../package.json').version),
      }),
    ],
    optimization: {
      // Library and CLI configs turn minification on themselves.
      minimize: false,
    },
    stats: {
      warnings: false,
    }
  };
}

module.exports = createBaseConfig;
