// Ambient types for CSS Module imports (`import styles from './x.module.css'`).
// Vite handles the runtime; this gives TypeScript the className map type.
declare module "*.module.css" {
  const classes: { readonly [key: string]: string };
  export default classes;
}
