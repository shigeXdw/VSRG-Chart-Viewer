(function () {
  "use strict";

  const layersByChart = new WeakMap();
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  let activeChart, activeLayers = [];

  function localPath(path) {
    const normalized = path.replaceAll("\\", "/").toLowerCase();
    if (!normalized || /^[/:]|:/.test(normalized) || normalized.split("/").includes("..")) return "";
    return normalized.replace(/^\.\//, "");
  }

  async function prepare(chart, files) {
    if (!files || !window.fengari) return;
    const resources = new Map();
    const layers = [];
    for (const [kind, folder] of Object.entries(chart.ksh.visualRoots)) {
      if (!folder || !files.has(`${folder}/${kind}.lua`)) continue;
      if (!resources.has(folder)) {
        const scripts = new Map(), images = new Map();
        const prefix = `${folder}/`;
        const entries = [...files].filter(([path, file]) => path.startsWith(prefix) && file.size <= 8 * 1024 * 1024);
        await Promise.all(entries.slice(0, 96).map(async ([path, file]) => {
          const name = localPath(path.slice(prefix.length));
          if (!name) return;
          try {
            if (/\.(lua|fs)$/.test(name) && file.size <= 256 * 1024) scripts.set(name, await file.text());
            if (/\.(png|jpe?g|webp|bmp)$/.test(name)) images.set(name, await createImageBitmap(file));
          } catch { /* Missing or invalid assets are handled when a script requests them. */ }
        }));
        resources.set(folder, { scripts, images });
      }
      const assets = resources.get(folder);
      if (assets.scripts.has(`${kind}.lua`)) layers.push({ ...assets, kind });
    }
    if (layers.length) layersByChart.set(chart, layers);
  }

  function webFragment(source) {
    const fragment = source
      .replace(/^\s*#\s*(?:version[^\r\n]*|extension\s+GL_ARB_separate_shader_objects[^\r\n]*)/gm, "")
      .replace(/layout\s*\(\s*location\s*=\s*\d+\s*\)\s*in\s+/g, "in ");
    const types = new Map(Array.from(fragment.matchAll(/\b(int|float)\s+([A-Za-z_]\w*)\s*(?=[,;=)])/g),
      ([, type, name]) => [name, type]));
    types.set("pow", "float");
    const typeOf = name => /^\d+$/.test(name) ? "int" : name.includes(".") ? "float" : types.get(name);
    const float = name => /^\d/.test(name) ? name + ".0" : `float(${name})`;
    // Desktop GLSL permits implicit integer promotion that GLSL ES rejects.
    return fragment.replace(/\b(ivec2\s+)?(viewport|screenCenter)\b(?!\s*\.)/g,
      (match, declaration, name) => declaration ? match : `vec2(${name})`)
      .replace(/(?<![.\w])(\d+(?:\.\d*)?|\.\d+|[A-Za-z_]\w*)(\s*(?:[+*/<>-]|[<>]=)\s*)(\d+(?:\.\d*)?|\.\d+|[A-Za-z_]\w*)(?![.\w])/g, (match, a, op, b) => {
        if (typeOf(a) === "int" && typeOf(b) === "float") return float(a) + op + b;
        if (typeOf(a) === "float" && typeOf(b) === "int") return a + op + float(b);
        return match;
      });
  }

  function makeShader(source) {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { antialias: false, depth: false, premultipliedAlpha: false });
    if (!gl) throw new Error("WebGL 2 is unavailable");
    const header = "#version 300 es\nprecision highp float;\nprecision highp int;\n";
    const vertex = `${header}
      uniform ivec2 viewport;
      out vec2 texVp;
      void main() {
        vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
        gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
        texVp = vec2(p.x, 1.0 - p.y) * vec2(viewport);
      }`;
    const fragment = header + webFragment(source);
    const program = gl.createProgram();
    for (const [type, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, code);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        const error = gl.getShaderInfoLog(shader);
        gl.deleteShader(shader);
        gl.deleteProgram(program);
        throw new Error(error || "Shader could not compile");
      }
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const error = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      throw new Error(error || "Shader could not link");
    }
    const uniforms = new Map(), textures = new Map();
    const location = name => {
      if (!uniforms.has(name)) uniforms.set(name, gl.getUniformLocation(program, name));
      return uniforms.get(name);
    };
    const texture = (name, image, flip) => {
      const uniform = location(name);
      if (!uniform || !image) return;
      let entry = textures.get(name);
      if (!entry) {
        if (textures.size >= 12) return;
        entry = { handle: gl.createTexture(), unit: textures.size };
        textures.set(name, entry);
      }
      gl.activeTexture(gl.TEXTURE0 + entry.unit);
      gl.bindTexture(gl.TEXTURE_2D, entry.handle);
      if (flip || entry.image !== image) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        if (entry.width === image.width && entry.height === image.height) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
        } else {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
          entry.width = image.width;
          entry.height = image.height;
        }
        entry.image = image;
      }
      gl.uniform1i(uniform, entry.unit);
    };
    return {
      draw(frame, values, images) {
        const { context: ctx, width, height, foreground, beat, time } = frame;
        const source = ctx.canvas, scale = Math.min(1, 1440 / Math.max(source.width, source.height));
        const w = Math.max(1, Math.round(source.width * scale)), h = Math.max(1, Math.round(source.height * scale));
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        gl.viewport(0, 0, w, h);
        gl.useProgram(program);
        gl.uniform2i(location("viewport"), Math.round(width), Math.round(height));
        gl.uniform2i(location("screenCenter"), Math.round(width * .5), Math.round(height * .18));
        gl.uniform3f(location("timing"), beat % 1, beat % 1, time);
        gl.uniform1f(location("objectGlow"), 1);
        if (foreground) texture("texFrameBuffer", source, true);
        for (const [name, image] of images) texture(name, image, false);
        for (const [name, { value, int }] of values) {
          if (int) gl.uniform1i(location(name), value);
          else gl.uniform1f(location(name), value);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        ctx.drawImage(canvas, 0, 0, width, height);
      },
      close() {
        for (const { handle } of textures.values()) gl.deleteTexture(handle);
        gl.deleteProgram(program);
      }
    };
  }

  function openLayer({ kind, scripts, images }, frame) {
    const { lua, lauxlib: aux, lualib, to_luastring: bytes } = window.fengari;
    const L = aux.luaL_newstate(), api = kind === "fg" ? "foreground" : "background";
    const imageHandles = [...images.values()];
    const uniforms = new Map(), textures = new Map();
    let shader, frameState = frame, instructions = 0, includeDepth = 0;
    let gradientColors, gradient;
    const text = i => lua.lua_tojsstring(L, i) || "";
    const number = (i, fallback = 0) => {
      const value = lua.lua_isnumber(L, i) ? lua.lua_tonumber(L, i) : fallback;
      return Number.isFinite(value) ? value : fallback;
    };
    const push = (...values) => {
      values.forEach(value => typeof value === "string" ? lua.lua_pushstring(L, bytes(value)) : lua.lua_pushnumber(L, value));
      return values.length;
    };
    const fail = message => aux.luaL_error(L, bytes(message));
    const register = (name, funcs) => {
      lua.lua_newtable(L);
      for (const [key, func] of Object.entries(funcs)) {
        if (typeof func === "number") lua.lua_pushinteger(L, func);
        else lua.lua_pushcfunction(L, () => func() || 0);
        lua.lua_setfield(L, -2, bytes(key));
      }
      lua.lua_setglobal(L, bytes(name));
    };
    const run = filename => {
      const script = scripts.get(filename);
      if (!script || includeDepth >= 12) return fail("Could not include " + filename);
      includeDepth++;
      const code = bytes(script);
      try {
        const loaded = aux.luaL_loadbufferx(L, code, code.length, bytes(filename), bytes("t"));
        if (loaded !== lua.LUA_OK || lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) return lua.lua_error(L);
      } finally { includeDepth--; }
      return 0;
    };
    const ink = index => {
      const channel = i => Math.round(clamp(number(i), 0, 255));
      return `rgba(${channel(index)},${channel(index + 1)},${channel(index + 2)},${clamp(number(index + 3, 255), 0, 255) / 255})`;
    };
    const ctx = () => frameState.context;
    try {
      // Open only the libraries used by chart visuals. Includes and images resolve within their layer folder.
      for (const [name, open] of [["_G", lualib.luaopen_base], ["table", lualib.luaopen_table],
        ["string", lualib.luaopen_string], ["math", lualib.luaopen_math]]) {
        aux.luaL_requiref(L, bytes(name), open, 1);
        lua.lua_pop(L, 1);
      }
      for (const name of ["load", "loadfile", "collectgarbage", "print", "pcall", "xpcall"]) {
        lua.lua_pushnil(L); lua.lua_setglobal(L, bytes(name));
      }
      lua.lua_getglobal(L, bytes("string"));
      lua.lua_pushnil(L); lua.lua_setfield(L, -2, bytes("rep"));
      lua.lua_pop(L, 1);
      lua.lua_pushcfunction(L, () => run(localPath(text(1))));
      lua.lua_setglobal(L, bytes("dofile"));
      lua.lua_sethook(L, () => { if (++instructions > 45) fail("Visual script exceeded its instruction limit"); }, lua.LUA_MASKCOUNT, 2000);

      register("game", { GetResolution: () => push(frameState.width, frameState.height), GetMousePos: () => push(0, 0) });
      register("gfx", {
        LoadSkinFont: () => 0,
        CreateImage: () => push(imageHandles.indexOf(images.get(localPath(text(1)))) + 1 || -1),
        BeginPath: () => { ctx().beginPath(); },
        Rect: () => { ctx().rect(number(1), number(2), number(3), number(4)); },
        Fill: () => { ctx().fill(); },
        FillColor: () => { ctx().fillStyle = ink(1); },
        GradientColors: () => { gradientColors = [ink(1), ink(5)]; },
        LinearGradient: () => {
          gradient = ctx().createLinearGradient(number(1), number(2), number(3), number(4));
          const [start, end] = gradientColors || ["transparent", "transparent"];
          gradient.addColorStop(0, start); gradient.addColorStop(1, end);
          return push(1);
        },
        FillPaint: () => { if (gradient) ctx().fillStyle = gradient; },
        Translate: () => { ctx().translate(number(1), number(2)); },
        Scale: () => { ctx().scale(number(1, 1), number(2, 1)); },
        Rotate: () => { ctx().rotate(number(1)); },
        ResetTransform: () => { ctx().setTransform(frameState.transform); },
        ImageRect: () => {
          const image = imageHandles[number(5) - 1];
          if (!image) return;
          const x = number(1), y = number(2), w = number(3), h = number(4), angle = number(7);
          const target = ctx();
          target.save();
          target.globalAlpha *= clamp(number(6, 1), 0, 1);
          target.translate(x + w / 2, y + h / 2);
          if (angle) target.rotate(angle);
          target.drawImage(image, -w / 2, -h / 2, w, h);
          target.restore();
        },
        FontSize: () => { ctx().font = `${clamp(number(1), 1, 256)}px monospace`; },
        TextAlign: () => { ctx().textAlign = "left"; ctx().textBaseline = number(1) & 4 ? "bottom" : "top"; },
        Text: () => { ctx().fillText(text(1), number(2), number(3)); },
        TEXT_ALIGN_LEFT: 1, TEXT_ALIGN_TOP: 2, TEXT_ALIGN_BOTTOM: 4
      });
      register(api, {
        GetPath: () => push(""),
        GetTiming: () => push(frameState.beat % 1, frameState.beat % 1, frameState.time),
        GetScreenCenter: () => push(frameState.width * .5, frameState.height * .18),
        LoadTexture: () => {
          const image = images.get(localPath(text(2)));
          if (image && textures.size < 11) textures.set(text(1), image);
        },
        SetParamf: () => { if (uniforms.size < 128) uniforms.set(text(1), { value: number(2), int: false }); },
        SetParami: () => { if (uniforms.size < 128) uniforms.set(text(1), { value: Math.trunc(number(2)), int: true }); },
        DrawShader: () => {
          const file = scripts.get(`${kind}.fs`);
          if (!file) return;
          try {
            shader ||= makeShader(file);
            shader.draw(frameState, uniforms, textures);
          } catch (error) { return fail(error.message); }
        }
      });
      const filename = `${kind}.lua`, code = bytes(scripts.get(filename));
      if (aux.luaL_loadbufferx(L, code, code.length, bytes(filename), bytes("t")) !== lua.LUA_OK ||
          lua.lua_pcall(L, 0, 0, 0) !== lua.LUA_OK) throw new Error(text(-1));
    } catch (error) {
      shader?.close(); lua.lua_close(L);
      throw error;
    }
    return {
      draw(frame, delta) {
        frameState = frame;
        instructions = 0;
        lua.lua_getglobal(L, bytes(`render_${kind}`));
        if (!lua.lua_isfunction(L, -1)) { lua.lua_pop(L, 1); return false; }
        push(delta);
        if (lua.lua_pcall(L, 1, 0, 0) !== lua.LUA_OK) throw new Error(text(-1));
        return true;
      },
      close() { shader?.close(); lua.lua_close(L); }
    };
  }

  function clear() {
    for (const layer of activeLayers) layer.renderer?.close();
    activeChart = null;
    activeLayers = [];
  }

  function drawLayer(layer, frame) {
    if (!layer || layer.failed) return false;
    const ctx = frame.context;
    const elapsed = frame.time - (layer.time ?? frame.time);
    const resized = frame.width !== layer.width || frame.height !== layer.height;
    ctx.save();
    try {
      if (resized || (layer.kind === "bg" && (elapsed < -.001 || elapsed > .35))) {
        layer.renderer?.close(); layer.renderer = null;
      }
      layer.renderer ||= openLayer(layer, frame);
      layer.time = frame.time;
      layer.width = frame.width;
      layer.height = frame.height;
      return layer.renderer.draw(frame, clamp(elapsed, 0, .1));
    } catch (error) {
      layer.failed = true;
      layer.renderer?.close(); layer.renderer = null;
      const message = `Chart ${layer.kind === "fg" ? "foreground" : "background"}: ${error.message || "Script failed"}`;
      if (!frame.chart.diagnostics.includes(message)) frame.chart.diagnostics.push(message);
      console.warn(message);
      return false;
    } finally { ctx.restore(); }
  }

  function draw(options, drawField) {
    const { chart, context, time, kshVisuals = true } = options;
    if (activeChart !== chart || !kshVisuals) {
      clear();
      if (kshVisuals && layersByChart.has(chart)) {
        activeChart = chart;
        activeLayers = layersByChart.get(chart).map(layer => ({ ...layer }));
      }
    }
    if (!activeLayers.length) return drawField(options);
    const frame = { ...options, transform: context.getTransform(), beat: chart.secondsToBeat(time) };
    const background = drawLayer(activeLayers.find(layer => layer.kind === "bg"), frame);
    drawField({ ...options, hasBackdrop: background || options.hasBackdrop });
    drawLayer(activeLayers.find(layer => layer.kind === "fg"), { ...frame, foreground: true });
  }

  window.KshChartEffects = { prepare, draw, clear };
})();
