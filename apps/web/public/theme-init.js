// Applies the saved theme before the app loads, so the page never flashes the wrong colors.
(function () {
  var theme = "dark";
  try {
    theme = localStorage.getItem("openbot.theme") || "system";
    if (theme === "system") theme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch (e) {
    theme = "dark";
  }
  document.documentElement.dataset.theme = theme;
})();
