/** Tailwind v4 走 CSS-first 配置，这里只挂 PostCSS 插件，不生成 tailwind.config.js */
const config = {
  plugins: {
    '@tailwindcss/postcss': {},
  },
};

export default config;
