import Constants from "expo-constants";

const appVariant = Constants.expoConfig?.extra?.appVariant;

export const PADCODE_BRAND_MARK_SOURCE =
  appVariant === "development"
    ? require("../../assets/brand/padcode-dev-1024.png")
    : appVariant === "preview"
      ? require("../../assets/brand/padcode-preview-1024.png")
      : require("../../assets/brand/padcode-1024.png");
