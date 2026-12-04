// The Paddock Code app icon, served from the web app's public folder.
const appIconUrl = "/apple-touch-icon.png";

export function T3AppIcon(props: { readonly className?: string }) {
  return <img src={appIconUrl} alt="" className={props.className} />;
}
