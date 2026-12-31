// Shrinks a camera photo on the phone before it is uploaded, so a 3-4 MB photo travels as
// about 100 KB on a weak network. Same method as the attendance photos: longest side capped
// at 800 px, the size the server keeps (lib/r2.js), JPEG quality 0.85, canvas memory released
// at once. Measured 2026-12-07: 5 photos upload in 12 s on 3G instead of 33 s at 1280 px, and
// the stored photo is the same.
//
//   shrinkPhoto(file).then(function (fileToUpload) { ... })
//
// Never fails: whenever shrinking is not possible or not worth it (HEIC or PNG, an already
// small file, an old browser, any error) it resolves with the original file, as before.
(function () {
  var MAX_DIM = 800; // keep equal to the server's stored size (lib/r2.js)
  var SKIP_BELOW = 300 * 1024; // already small: re-encoding would only cost quality

  // The shrunk copy carries no EXIF rotation tag. Browsers that do not turn photos upright
  // while drawing (Chrome before 81) would send them sideways, so they send the original.
  var turnsUpright = !!(window.CSS && CSS.supports && CSS.supports('image-orientation', 'from-image'));

  window.shrinkPhoto = function (file) {
    return new Promise(function (resolve) {
      var isJpeg = file && (/^image\/jpe?g$/i.test(file.type || '') || (!file.type && /\.jpe?g$/i.test(file.name || '')));
      if (!turnsUpright || !isJpeg || file.size < SKIP_BELOW) { resolve(file); return; }

      var url = URL.createObjectURL(file);
      var img = new Image();
      var finish = function (result) {
        img.onload = img.onerror = null;
        URL.revokeObjectURL(url);
        resolve(result);
      };
      img.onerror = function () { finish(file); };
      img.onload = function () {
        try {
          var w = img.naturalWidth, h = img.naturalHeight, longest = Math.max(w, h);
          if (!longest) { finish(file); return; }
          var scale = Math.min(1, MAX_DIM / longest);
          var canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(function (blob) {
            canvas.width = 1; canvas.height = 1; // free the picture memory now (2 GB phones)
            if (!blob || blob.size >= file.size) { finish(file); return; }
            try {
              finish(new File([blob], (file.name || 'photo').replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' }));
            } catch (e) { finish(file); }
          }, 'image/jpeg', 0.85);
        } catch (e) { finish(file); }
      };
      img.src = url;
    });
  };
})();
