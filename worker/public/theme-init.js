try {
  var savedScheme = localStorage.getItem('color-scheme');
  if (savedScheme === 'light' || savedScheme === 'dark') {
    document.querySelector('meta[name="color-scheme"]').content = savedScheme;
  }
} catch (e) {}
