const { withEntitlementsPlist } = require("expo/config-plugins");

// expo-notifications always signs `aps-environment`. Builds without a relay cannot receive push,
// so they leave it out and need no Push Notifications capability on the App ID.
module.exports = function withoutIosPushEntitlement(config) {
  return withEntitlementsPlist(config, (modConfig) => {
    delete modConfig.modResults["aps-environment"];
    return modConfig;
  });
};
