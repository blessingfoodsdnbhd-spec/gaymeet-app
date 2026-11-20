module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    // Reanimated 4 split the worklets runtime into its own package;
    // react-native-reanimated/plugin is now just a forwarder to this.
    plugins: ['react-native-worklets/plugin'],
  };
};
