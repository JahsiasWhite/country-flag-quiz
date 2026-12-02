import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import RBush from 'rbush';
import './App.css';

import countryMeta from './countries-map.json';
import QuizMenu from './QuizMenu.jsx';
import {
  BORDER_LINE_COLOR,
  FULL_BRIGHTNESS,
  BACKGROUND_COLOR,
} from './constants.js';
import {
  MIN_HIT_SIZE_DEG,
  expandBBox,
  degDistance,
  ringArea,
  ringFocus,
} from './geoUtils.js';

function lonLatToVec3(lon, lat, radius) {
  const phi = (90 - lat) * (Math.PI / 180);
  const theta = (lon + 180) * (Math.PI / 180);
  const x = -radius * Math.sin(phi) * Math.cos(theta);
  const z = radius * Math.sin(phi) * Math.sin(theta);
  const y = radius * Math.cos(phi);
  return new THREE.Vector3(x, y, z);
}

function pointInRing(point, ring) {
  let [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0],
      yi = ring[i][1];
    const xj = ring[j][0],
      yj = ring[j][1];
    const intersect =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInPolygon(point, polygon) {
  if (!polygon || !polygon.length) return false;
  const outer = polygon[0];
  if (!pointInRing(point, outer)) return false;
  for (let i = 1; i < polygon.length; i++) {
    if (pointInRing(point, polygon[i])) return false;
  }
  return true;
}

function pointInMultiPolygon(point, multi) {
  for (const poly of multi) {
    if (pointInPolygon(point, poly)) return true;
  }
  return false;
}

// Bounding boxes for one polygon (array of rings). Splits at the antimeridian
// so countries like Fiji/Kiribati don't cover the whole globe in the spatial index.
function bboxesForPolygon(polygon) {
  const lons = [];
  const lats = [];
  for (const ring of polygon) {
    for (const [x, y] of ring) {
      lons.push(x);
      lats.push(y);
    }
  }
  if (!lons.length) return [];

  const minY = Math.min(...lats);
  const maxY = Math.max(...lats);
  const minX = Math.min(...lons);
  const maxX = Math.max(...lons);

  if (maxX - minX <= 180) {
    return [{ minX, minY, maxX, maxY }];
  }

  const east = lons.filter((l) => l >= 0);
  const west = lons.filter((l) => l < 0);
  const boxes = [];
  if (east.length) {
    boxes.push({
      minX: Math.min(...east),
      minY,
      maxX: Math.max(...east),
      maxY,
    });
  }
  if (west.length) {
    boxes.push({
      minX: Math.min(...west),
      minY,
      maxX: Math.max(...west),
      maxY,
    });
  }
  return boxes;
}

function featureName(props = {}) {
  return props.ADMIN || props.NAME || props.name || 'Unknown';
}

const fetchCache = new Map();
async function cachedJSON(url) {
  if (fetchCache.has(url)) return fetchCache.get(url);
  const p = fetch(url).then((r) => {
    if (!r.ok) throw new Error(`Failed ${r.status} for ${url}`);
    return r.json();
  });
  fetchCache.set(url, p);
  return p;
}

export default function GlobeWikipediaApp() {
  const mountRef = useRef(null);
  const [hoverInfo, setHoverInfo] = useState(null);
  // Which country the info card shows, and the card itself, so moving within
  // one country just slides the card instead of re-rendering the app.
  const hoverNameRef = useRef(null);
  const hoverCardRef = useRef(null);
  const [status, setStatus] = useState('Loading globe…');
  const stateRef = useRef({ features: [] });
  const quizRef = useRef(null);

  useEffect(() => {
    const mount = mountRef.current;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BACKGROUND_COLOR);

    const camera = new THREE.PerspectiveCamera(
      55,
      mount.clientWidth / mount.clientHeight,
      0.1,
      1000
    );
    camera.position.set(0, 0, 10);

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    mount.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.enablePan = true;
    controls.minDistance = 2.2;
    controls.maxDistance = 8;

    controls.panSpeed = 0.5;
    controls.rotateSpeed = 0.8;
    function updateControlSpeeds() {
      // scale speeds depending on distance (closer = slower)
      const distance = camera.position.length();
      const scale = THREE.MathUtils.clamp(
        distance / controls.maxDistance,
        0.3,
        1
      );

      controls.rotateSpeed = 0.8 * scale;
      controls.panSpeed = 0.5 * scale;
    }

    // Orbit the camera around the globe (never lerp through the center)
    let cameraAnimId = 0;
    const moveCameraToCountry = (lat, lon, spanDeg = 8) => {
      // Smaller countries → closer zoom (respect minDistance)
      const targetRadius = THREE.MathUtils.clamp(
        2.35 + Math.log10(Math.max(spanDeg, 0.08) + 0.15) * 1.35,
        controls.minDistance + 0.12,
        4.2
      );
      const startPos = camera.position.clone();
      const startDir = startPos.clone().normalize();
      const endDir = lonLatToVec3(lon, lat, 1).normalize();
      const startRadius = Math.max(startPos.length(), controls.minDistance);

      const angle = startDir.angleTo(endDir);
      const duration = 800 + (angle / Math.PI) * 1600;
      const startTime = Date.now();
      const animId = ++cameraAnimId;

      // Rotation that takes startDir → endDir around the globe
      const axis = new THREE.Vector3().crossVectors(startDir, endDir);
      if (axis.lengthSq() < 1e-10) {
        // Parallel or opposite — pick a stable perpendicular axis
        axis
          .crossVectors(startDir, new THREE.Vector3(0, 1, 0))
          .normalize();
        if (axis.lengthSq() < 1e-10) {
          axis
            .crossVectors(startDir, new THREE.Vector3(1, 0, 0))
            .normalize();
        }
      } else {
        axis.normalize();
      }
      const quat = new THREE.Quaternion();

      controls.enabled = false;

      const animateCamera = () => {
        if (animId !== cameraAnimId) return;

        const elapsed = Date.now() - startTime;
        const progress = Math.min(elapsed / duration, 1);
        const t = 1 - Math.pow(1 - progress, 3);

        quat.setFromAxisAngle(axis, angle * t);
        const dir = startDir.clone().applyQuaternion(quat);
        const radius = THREE.MathUtils.lerp(startRadius, targetRadius, t);
        camera.position.copy(dir.multiplyScalar(radius));
        controls.target.set(0, 0, 0);

        if (progress < 1) {
          requestAnimationFrame(animateCamera);
        } else {
          controls.enabled = true;
        }
      };

      animateCamera();
    };

    stateRef.current.moveCameraToCountry = moveCameraToCountry;

    scene.add(new THREE.AmbientLight(FULL_BRIGHTNESS, 0.6));
    const dir = new THREE.DirectionalLight(FULL_BRIGHTNESS, 1.0);
    dir.position.set(-5, 3, 1);
    scene.add(dir);

    const group = new THREE.Group();
    scene.add(group);
    const R = 2;

    const sphereGeo = new THREE.SphereGeometry(R, 96, 96);
    const texLoader = new THREE.TextureLoader();
    const material = new THREE.MeshPhongMaterial({ color: 0xffffff, shininess: 8 });

    texLoader.load('/8k_earth_daymap.jpg', (map) => {
      map.anisotropy = 8;
      material.map = map;
      material.needsUpdate = true;
    });
    const globe = new THREE.Mesh(sphereGeo, material);
    group.add(globe);

    const atm = new THREE.Mesh(
      new THREE.SphereGeometry(R * 1.02, 64, 64),
      new THREE.MeshBasicMaterial({
        color: 0x93c5fd,
        transparent: true,
        opacity: 0.08,
      })
    );
    group.add(atm);

    const bordersGroup = new THREE.Group();
    group.add(bordersGroup);

    const fetchBorders = async () => {
      setStatus('Loading country borders…');
      // Simplified copy of the geo-countries dataset; regenerate with
      // `npm run build:borders`.
      const geo = await cachedJSON('/countries.geojson');
      const features = geo.features;

      const lineMat = new THREE.LineBasicMaterial({
        linewidth: 1,
        transparent: false,
        opacity: 0.65,
        vertexColors: true,
      });

      // This lets us map country names to materials
      // so we can highlight them later
      const countryLines = {}; // store country name -> array of line objects
      const segments = [];
      const colors = [];
      const defaultColor = new THREE.Color(BORDER_LINE_COLOR);

      // Shared borders exist in both countries; index by lon/lat so highlighting
      // can recolor every copy and win over neighboring white lines.
      const borderEdgeIndex = new Map();
      const countryEdgeKeys = {};
      const quantizeLonLat = (v) => Math.round(v * 1000);
      const edgeKeyLonLat = (lon1, lat1, lon2, lat2) => {
        const a = `${quantizeLonLat(lon1)},${quantizeLonLat(lat1)}`;
        const b = `${quantizeLonLat(lon2)},${quantizeLonLat(lat2)}`;
        return a < b ? `${a}|${b}` : `${b}|${a}`;
      };
      const registerEdge = (name, lon1, lat1, lon2, lat2, vertexIndex) => {
        const key = edgeKeyLonLat(lon1, lat1, lon2, lat2);
        if (!countryEdgeKeys[name]) countryEdgeKeys[name] = new Set();
        countryEdgeKeys[name].add(key);
        let list = borderEdgeIndex.get(key);
        if (!list) {
          list = [];
          borderEdgeIndex.set(key, list);
        }
        list.push(vertexIndex);
      };

      const addRing = (ring, countryName) => {
        for (let i = 0; i < ring.length - 1; i++) {
          const [lon1, lat1] = ring[i];
          const [lon2, lat2] = ring[i + 1];

          const vertexIndex = segments.length / 3;
          const v1 = lonLatToVec3(lon1, lat1, R * 1.002);
          const v2 = lonLatToVec3(lon2, lat2, R * 1.002);

          segments.push(v1.x, v1.y, v1.z);
          segments.push(v2.x, v2.y, v2.z);

          // push default color twice (for both vertices)
          colors.push(defaultColor.r, defaultColor.g, defaultColor.b);
          colors.push(defaultColor.r, defaultColor.g, defaultColor.b);

          registerEdge(countryName, lon1, lat1, lon2, lat2, vertexIndex);
        }
      };

      let vertexOffset = 0;
      for (const f of features) {
        const geom = f.geometry;
        if (!geom) continue;

        const name = featureName(f.properties);

        const coords = geom.coordinates;
        const type = geom.type;

        const start = vertexOffset; // record start of this country’s data

        if (type === 'Polygon') {
          for (const ring of coords) {
            addRing(ring, name);
            vertexOffset += (ring.length - 1) * 2; // two vertices per segment
          }
        } else if (type === 'MultiPolygon') {
          for (const poly of coords) {
            for (const ring of poly) {
              addRing(ring, name);
              vertexOffset += (ring.length - 1) * 2;
            }
          }
        }

        const count = vertexOffset - start;
        countryLines[name] = { start, count };
      }

      // Build merged geometry
      // These borders are by far the most performance-intensive part
      // Merging them should have no visual impact but makes rendering 100x faster
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(segments, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      const mergedLines = new THREE.LineSegments(g, lineMat);
      bordersGroup.add(mergedLines);

      // For highlighting, we need to create a separate group thats overlaid ontop
      const highlightGroup = new THREE.Group();
      highlightGroup.renderOrder = 999; // render last
      group.add(highlightGroup);
      stateRef.current.highlightGroup = highlightGroup;

      stateRef.current.countryLines = countryLines;
      stateRef.current.bordersGeometry = g;
      stateRef.current.bordersMesh = mergedLines;
      stateRef.current.borderEdgeIndex = borderEdgeIndex;
      stateRef.current.countryEdgeKeys = countryEdgeKeys;

      // Index each polygon separately (and split antimeridian bboxes) so overseas
      // territories / dateline countries don't hijack clicks across the ocean.
      const tree = new RBush();
      const items = [];
      const countriesByName = {};

      for (const f of features) {
        const geom = f.geometry;
        if (!geom) continue;
        const name = featureName(f.properties);
        countriesByName[name] = { name, geometry: geom };

        const polys =
          geom.type === 'Polygon'
            ? [geom.coordinates]
            : geom.type === 'MultiPolygon'
              ? geom.coordinates
              : [];

        for (const poly of polys) {
          const boxes = bboxesForPolygon(poly);
          const outer = poly[0];
          const area = ringArea(outer);
          const focus = outer?.length ? ringFocus(outer) : null;
          const naturalW = boxes.length
            ? Math.max(...boxes.map((b) => b.maxX - b.minX))
            : 0;
          const naturalH = boxes.length
            ? Math.max(...boxes.map((b) => b.maxY - b.minY))
            : 0;
          const isTiny =
            area < 0.02 ||
            (naturalW < MIN_HIT_SIZE_DEG && naturalH < MIN_HIT_SIZE_DEG);
          const polyFeature = {
            name,
            geometry: { type: 'Polygon', coordinates: poly },
          };
          for (const box of boxes) {
            const padded = isTiny ? expandBBox(box) : box;
            const item = {
              ...padded,
              feature: polyFeature,
              isTiny,
              center: focus ? [focus.lon, focus.lat] : null,
              hitRadius: MIN_HIT_SIZE_DEG / 2,
              polyArea: area,
            };
            tree.insert(item);
            items.push(item);
          }
        }
      }

      stateRef.current.features = items;
      stateRef.current.countriesByName = countriesByName;
      stateRef.current.tree = tree;

      setStatus('Ready');
    };

    fetchBorders().catch((e) => {
      console.error(`Error: ${e.message}`);
      setStatus('Failed to load borders');
    });

    const raycaster = new THREE.Raycaster();
    const mouse = new THREE.Vector2();
    let isDragging = false;
    let mouseDownPos = { x: 0, y: 0 };

    function onResize() {
      camera.aspect = mount.clientWidth / mount.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(mount.clientWidth, mount.clientHeight);
    }

    function onMouseDown(ev) {
      mouseDownPos = { x: ev.clientX, y: ev.clientY };
      isDragging = false;
    }

    function onMouseMoveDrag(ev) {
      if (
        Math.abs(ev.clientX - mouseDownPos.x) > 2 ||
        Math.abs(ev.clientY - mouseDownPos.y) > 2
      )
        isDragging = true;
    }

    // Globe point under a screen position, as [lon, lat], or null for space.
    function pointAt(clientX, clientY) {
      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(mouse, camera);
      const intersects = raycaster.intersectObject(globe, false);
      if (!intersects.length) return null;
      const p = intersects[0].point.clone().normalize();
      const lat = 90 - (Math.acos(p.y) * 180) / Math.PI;
      let lon = (Math.atan2(p.z, -p.x) * 180) / Math.PI - 180;
      if (lon < -180) lon += 360;
      if (lon > 180) lon -= 360;
      return [lon, lat];
    }

    function hideInfo() {
      if (hoverNameRef.current === null) return;
      hoverNameRef.current = null;
      setHoverInfo(null);
    }

    // Shows the country info card next to a screen position, kept on screen.
    function showInfo(feature, clientX, clientY) {
      const rect = renderer.domElement.getBoundingClientRect();
      const tooltipWidth = 260;
      const tooltipHeight = 80;
      const padding = 20;

      let x = clientX - rect.left + padding;
      let y = clientY - rect.top;
      if (x + tooltipWidth > rect.width) {
        x = clientX - rect.left - tooltipWidth - padding;
      }
      if (y + tooltipHeight > rect.height) {
        y = clientY - rect.top - tooltipHeight - padding;
      }
      x = Math.max(padding, x);
      y = Math.max(padding, y);

      // Same country: just move the card.
      if (hoverNameRef.current === feature.name && hoverCardRef.current) {
        hoverCardRef.current.style.left = `${x}px`;
        hoverCardRef.current.style.top = `${y}px`;
        return;
      }

      hoverNameRef.current = feature.name;
      const meta = countryMeta[feature.name] || {};
      setHoverInfo({
        country: meta.name || feature.name,
        capital: meta.capital || '—',
        flagUrl: meta.flag || null,
        pos: { x, y },
      });
    }

    function onMouseMove(ev) {
      // Dont show hover info when in quiz mode
      if (quizRef.current && quizRef.current.quizMode) return;

      const point = pointAt(ev.clientX, ev.clientY);
      const feature = point && hitCountry(point, stateRef.current.tree);
      if (feature) showInfo(feature, ev.clientX, ev.clientY);
      else hideInfo();
    }

    function hitCountry(point, tree) {
      if (!tree) return null;

      const [lon, lat] = point;
      const candidates = tree.search({
        minX: lon,
        minY: lat,
        maxX: lon,
        maxY: lat,
      });

      // Prefer exact polygon hits, smallest first (e.g. Lesotho over South Africa)
      let best = null;
      let bestArea = Infinity;

      for (const item of candidates) {
        const geom = item.feature.geometry;
        if (!geom) continue;
        const inside =
          (geom.type === 'Polygon' &&
            pointInPolygon(point, geom.coordinates)) ||
          (geom.type === 'MultiPolygon' &&
            pointInMultiPolygon(point, geom.coordinates));
        if (!inside) continue;

        const area = item.polyArea ?? (item.maxX - item.minX) * (item.maxY - item.minY);
        if (area < bestArea) {
          bestArea = area;
          best = item.feature;
        }
      }
      if (best) return best;

      // Fallback: expanded hit targets for microstates / tiny islands
      let bestTiny = null;
      let bestDist = Infinity;
      for (const item of candidates) {
        if (!item.isTiny || !item.center) continue;
        const dist = degDistance(point, item.center);
        if (dist <= item.hitRadius && dist < bestDist) {
          bestDist = dist;
          bestTiny = item.feature;
        }
      }
      return bestTiny;
    }

    function onClick(ev) {
      if (isDragging) return;
      const point = pointAt(ev.clientX, ev.clientY);
      const feature = point && hitCountry(point, stateRef.current.tree);
      const quizMode = Boolean(quizRef.current?.quizMode);

      // Outside a quiz, a tap shows the same card a mouse gets on hover —
      // phones have no hover, so this is how they explore.
      if (!quizMode) {
        if (feature) showInfo(feature, ev.clientX, ev.clientY);
        else hideInfo();
      }

      if (feature) {
        quizRef.current?.handleGlobeClick(feature.name);
      }
    }

    /* Mobile Stuff */
    let touchStartPos = { x: 0, y: 0 };
    function onTouchStart(ev) {
      const touch = ev.touches[0];
      if (!touch) return;
      touchStartPos = { x: touch.clientX, y: touch.clientY };
      isDragging = false;
    }
    function onTouchMove(ev) {
      const touch = ev.touches[0];
      if (!touch) return;
      if (
        Math.abs(touch.clientX - touchStartPos.x) > 2 ||
        Math.abs(touch.clientY - touchStartPos.y) > 2
      ) {
        isDragging = true;
        // The card would be left pointing at the wrong spot once the globe turns.
        hideInfo();
      }
    }
    function onTouchEnd(ev) {
      if (isDragging) return;
      const touch = ev.changedTouches?.[0];
      if (!touch) return;
      // Prevent the delayed synthetic click so we don't double-fire
      ev.preventDefault();
      onClick({ clientX: touch.clientX, clientY: touch.clientY });
    }
    const touchOpts = { passive: false };
    renderer.domElement.addEventListener('touchstart', onTouchStart, touchOpts);
    renderer.domElement.addEventListener('touchmove', onTouchMove, touchOpts);
    renderer.domElement.addEventListener('touchend', onTouchEnd, touchOpts);

    window.addEventListener('resize', onResize);
    renderer.domElement.addEventListener('mousedown', onMouseDown);
    renderer.domElement.addEventListener('mousemove', onMouseMoveDrag);
    renderer.domElement.addEventListener('mousemove', onMouseMove);
    renderer.domElement.addEventListener('click', onClick);

    let raf;
    const animate = () => {
      updateControlSpeeds();
      controls.update();
      renderer.render(scene, camera);
      raf = requestAnimationFrame(animate);
    };
    animate();

    return () => {
      cameraAnimId++;
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      renderer.domElement.removeEventListener('mousedown', onMouseDown);
      renderer.domElement.removeEventListener('mousemove', onMouseMoveDrag);
      renderer.domElement.removeEventListener('mousemove', onMouseMove);
      renderer.domElement.removeEventListener('click', onClick);
      renderer.domElement.removeEventListener('touchstart', onTouchStart);
      renderer.domElement.removeEventListener('touchmove', onTouchMove);
      renderer.domElement.removeEventListener('touchend', onTouchEnd);
      renderer.dispose();
      mount.removeChild(renderer.domElement);
    };
  }, []);

  return (
    <div
      style={{
        width: '100%',
        height: '97%',
        position: 'relative',
        fontFamily: "'Outfit', sans-serif",
      }}
    >
      <div
        ref={mountRef}
        style={{
          width: '100%',
          height: '100dvh',
          position: 'absolute',
          top: 0,
          left: 0,
          overflow: 'hidden',
        }}
      />

      {status !== 'Ready' && (
        <div className="loading-overlay" aria-live="polite">
          <div className="loading-spinner" />
          <div className="loading-text">{status}</div>
        </div>
      )}

      {hoverInfo && (
        <div
          ref={hoverCardRef}
          className="hover-info"
          style={{
            top: `${hoverInfo.pos.y}px`,
            left: `${hoverInfo.pos.x}px`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            {hoverInfo.flagUrl && (
              <img
                src={hoverInfo.flagUrl}
                alt="flag"
                style={{
                  width: '64px',
                  height: '40px',
                  objectFit: 'cover',
                  borderRadius: '2px',
                  border: '1px solid #ccc',
                }}
              />
            )}
            <div style={{ fontWeight: '600', lineHeight: '1.2' }}>
              {hoverInfo.country}
            </div>
          </div>
          <div style={{ fontSize: '12px', color: '#475569', marginTop: '4px' }}>
            <span style={{ fontWeight: '500' }}>Capital:</span>{' '}
            {hoverInfo.capital}
          </div>
        </div>
      )}

      {/* Quiz UI */}
      <QuizMenu
        countryMeta={countryMeta}
        stateRef={stateRef}
        ref={quizRef}
        onQuizStart={() => {
          hoverNameRef.current = null;
          setHoverInfo(null);
        }}
      />
    </div>
  );
}
