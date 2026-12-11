/* ========================================
   ILONGOSTAN LODGE — Core UI, Multi-Branch Room Explorer & Concierge
   ======================================== */

const MEDIA_VER = 'hd2';
const withMediaVer = src => (src && src.startsWith('/media/') && !src.includes('?') ? `${src}?v=${MEDIA_VER}` : src);

function acquireSiteScrollLock(owner) {
  if (window.IlongostanScrollLock?.acquire) {
    window.IlongostanScrollLock.acquire(owner);
  } else if (document.body) {
    document.body.style.overflow = 'hidden';
  }
}

function releaseSiteScrollLock(owner) {
  if (window.IlongostanScrollLock?.release) {
    window.IlongostanScrollLock.release(owner);
  } else if (document.body) {
    document.body.style.overflow = '';
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initDynamicYears();
  initNavbar();
  initBackToTop();
  initScrollReveal();
  initMediaExperience();
  initSmoothScroll();
  initAboutExploreChooser();
  initCounterAnimation();
  initRoomExplorer();
  initFaqAccordion();
  initInteractiveDelegation();
  initResponsiveUI();
  initLazyMaps();
  initSpeculativePrefetch();
  dismissPreloader();
  const deferIdle = () => {
    initParticles();
    initWhatsAppConcierge();
  };
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(deferIdle, { timeout: 1200 });
  } else {
    setTimeout(deferIdle, 700);
  }
});

function initDynamicYears() {
  const currentYear = new Date().getFullYear();
  document.querySelectorAll('[data-since-year]').forEach(el => {
    const startYear = Number(el.getAttribute('data-since-year'));
    if (!Number.isFinite(startYear) || startYear <= 1900) return;
    const years = Math.max(1, currentYear - startYear);
    el.textContent = String(years);
    if (el.hasAttribute('data-count')) {
      el.setAttribute('data-count', String(years));
    }
  });
  document.querySelectorAll('[data-current-year]').forEach(el => {
    el.textContent = String(currentYear);
  });
}

function loadDisplayFonts() {
  // Display & UI fonts are self-hosted via @font-face in style.css with metric-matched fallbacks.
}

function initSpeculativePrefetch() {
  if (typeof HTMLScriptElement !== 'undefined' && HTMLScriptElement.supports?.('speculationrules')) {
    return; // Native Chromium Speculation Rules header handles prerendering/prefetching
  }
  const prefetched = new Set();
  const maybePrefetch = e => {
    const a = e.target?.closest?.('a[href^="/"]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith('/api/') || href.startsWith('/#') || href.includes('#')) return;
    const clean = href.split('#')[0];
    if (!['/', '/dodoma', '/mbeya', '/dar', '/portal', '/privacy'].includes(clean) || prefetched.has(clean)) return;
    prefetched.add(clean);
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.as = 'document';
    link.href = clean;
    document.head.appendChild(link);
  };
  document.addEventListener('pointerenter', maybePrefetch, { capture: true, passive: true });
  document.addEventListener('touchstart', maybePrefetch, { capture: true, passive: true });
}

function dismissPreloader() {
  const preloader = document.getElementById('preloader');
  if (!preloader || preloader.dataset.dismissed) return;
  const hideNow = () => {
    if (preloader.dataset.dismissed) return;
    preloader.dataset.dismissed = '1';
    preloader.style.opacity = '0';
    setTimeout(() => { preloader.style.display = 'none'; }, 380);
  };
  setTimeout(hideNow, 180);
  window.addEventListener('load', hideNow, { once: true });
  setTimeout(hideNow, 1500);
}

function playYoutube(containerId, videoId) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const poster = container.querySelector('.video-overlay');
  const playerArea = container.querySelector('.yt-player-container');
  if (playerArea) {
    const safeId = encodeURIComponent(String(videoId || '').trim());
    playerArea.innerHTML = `
      <iframe title="Ilongostan Lodge Video Tour"
        referrerpolicy="strict-origin-when-cross-origin"
        src="https://www.youtube.com/embed/${safeId}?autoplay=1&rel=0&modestbranding=1"
        allow="autoplay; fullscreen"
        allowfullscreen></iframe>
    `;
    container.classList.add('playing');
    if (poster) poster.classList.add('hidden');
  }
}
window.playYoutube = playYoutube;

function initMediaExperience() {
  const lightbox = document.getElementById('lightbox');
  if (!lightbox) return;
  const lightboxImg = lightbox.querySelector('.lightbox-img');

  function closeLightbox() {
    if (!lightbox.classList.contains('active')) return;
    lightbox.classList.remove('active');
    releaseSiteScrollLock('lightbox');
    setTimeout(() => { lightboxImg.src = ''; }, 320);
  }

  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      closeLightbox();
    }
  });

  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-full-view], [data-lightbox]');
    if (!trigger) return;
    e.preventDefault();
    const src = trigger.getAttribute('data-full-view') || trigger.getAttribute('data-lightbox');
    if (src) {
      lightboxImg.src = src;
      lightbox.classList.add('active');
      acquireSiteScrollLock('lightbox');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && lightbox.classList.contains('active')) {
      e.preventDefault();
      closeLightbox();
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      const trigger = e.target.closest?.('[data-full-view], [data-lightbox]');
      if (trigger) {
        e.preventDefault();
        trigger.click();
      }
    }
  });

  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox || Boolean(e.target?.closest?.('.lightbox-close'))) {
      closeLightbox();
    }
  });
}

function initRoomExplorer() {
  const explorerContainer = document.querySelector('.room-explorer');
  if (!explorerContainer) return;

  const tabs = document.querySelectorAll('.explorer-tab');
  const heroImage = document.getElementById('heroImage');
  const heroCounter = document.getElementById('heroCounter');
  const thumbStrip = document.getElementById('explorerThumbs');
  const title = document.getElementById('roomTitle');
  const desc = document.getElementById('roomDesc');
  const categoryBadge = document.getElementById('roomCategory');
  const imageCountEl = document.getElementById('roomImageCount');
  const prevBtn = document.getElementById('heroPrev');
  const nextBtn = document.getElementById('heroNext');
  const fullscreenBtn = document.getElementById('heroFullscreen');
  const bookRoomBtn = document.getElementById('explorerBookBtn');

  let currentImages = [];
  let currentIndex = 0;
  let activeKey = tabs[0]?.dataset?.room || 'standard';

  const branchSlug = explorerContainer.dataset.hotelSlug || 'dodoma';

  const roomDataSets = {
    dodoma: {
      standard: {
        title: 'Standard Room',
        category: 'STANDARD · TZS 40,000 / NIGHT',
        priceTzs: 40000,
        desc: 'Our standard rooms offer elegant design and premium furniture at an affordable price. Experience the ILONGOSTAN standard of comfort with handcrafted dark wood furniture and premium bedding.',
        ytId: 'kIR3uH8tgv4',
        images: [
          '/media/rooms/standard/20260401_093044.webp',
          '/media/rooms/standard/20260401_093109.webp',
          '/media/rooms/standard/20260401_093135.webp',
        ],
        features: [
          { icon: '🛏️', label: 'Premium Bed', detail: 'King-size comfort' },
          { icon: '❄️', label: 'Climate Control', detail: 'Split AC system' },
          { icon: '🚿', label: 'Private Bath', detail: 'Stone-finished' },
          { icon: '✨', label: 'Luxury Finish', detail: 'Dark wood & stone' },
        ],
      },
      executive: {
        title: 'Executive Suite',
        category: 'EXECUTIVE · TZS 50,000 / NIGHT',
        priceTzs: 50000,
        desc: 'Superior furniture and spacious sizing for those who prioritize both business and relaxation. Designed for the modern professional with elegant views and premium finishes throughout.',
        ytId: 'gWdzuTZ27a4',
        images: [
          '/media/rooms/executive/20260401_092037.webp',
          '/media/rooms/executive/20260401_092042.webp',
          '/media/rooms/executive/20260401_092100.webp',
          '/media/rooms/executive/20260401_092116.webp',
          '/media/rooms/executive/20260401_092122.webp',
          '/media/rooms/executive/20260401_092214.webp',
          '/media/rooms/executive/20260401_092235.webp',
          '/media/rooms/executive/20260401_092258.webp',
          '/media/rooms/executive/20260401_092330.webp',
        ],
        features: [
          { icon: '🛏️', label: 'Executive Bed', detail: 'Oversized king' },
          { icon: '💼', label: 'Work Desk', detail: 'Business ready' },
          { icon: '🚿', label: 'Rain Shower', detail: 'Premium fixtures' },
          { icon: '🪟', label: 'Elegant Views', detail: 'Panoramic windows' },
        ],
      },
      king: {
        title: 'Royal King Suite',
        category: 'ROYAL · KING · TZS 70,000 / NIGHT',
        priceTzs: 70000,
        desc: 'Our most grand suite, featuring elegant views and furniture that redefined royalty. Experience the ultimate Ilongostan luxury with spacious design and meticulous craftsmanship.',
        ytId: 'zT-iayLN3OM',
        images: [
          '/media/rooms/king/20260401_093636.webp',
          '/media/rooms/king/20260401_093648.webp',
          '/media/rooms/king/20260401_093651.webp',
          '/media/rooms/king/20260401_093659.webp',
          '/media/rooms/king/20260401_093719.webp',
          '/media/rooms/king/20260401_093728.webp',
          '/media/rooms/king/20260401_093755.webp',
          '/media/rooms/king/20260401_093959.webp',
          '/media/rooms/king/20260401_094004.webp',
          '/media/rooms/king/20260401_094032.webp',
          '/media/rooms/king/20260401_094043.webp',
          '/media/rooms/king/20260401_094049.webp',
          '/media/rooms/king/20260401_094054.webp',
          '/media/rooms/king/20260401_094058.webp',
        ],
        features: [
          { icon: '👑', label: 'Royal Bed', detail: 'Grand king suite' },
          { icon: '🏔️', label: 'Grand Views', detail: 'Panoramic skyline' },
          { icon: '🛁', label: 'Luxury Bath', detail: 'Spa-level design' },
          { icon: '💎', label: 'Premium Suite', detail: 'Crown jewel' },
        ],
      },
      prince: {
        title: 'Royal Prince Suite',
        category: 'ROYAL · PRINCE · TZS 70,000 / NIGHT',
        priceTzs: 70000,
        desc: 'Discover elegant spacing and luxurious views. Every corner is crafted with sophisticated furniture and premium finishes. A room that embodies princely comfort and modern luxury.',
        ytId: '4LDvjx9NQ9k',
        images: [
          '/media/rooms/prince/20260401_091329.webp',
          '/media/rooms/prince/20260401_091348.webp',
          '/media/rooms/prince/20260401_091430.webp',
          '/media/rooms/prince/20260401_091435.webp',
          '/media/rooms/prince/20260401_091450.webp',
          '/media/rooms/prince/20260401_091519.webp',
          '/media/rooms/prince/20260401_091525.webp',
          '/media/rooms/prince/20260401_091602.webp',
          '/media/rooms/prince/20260401_091608.webp',
          '/media/rooms/prince/20260401_091624.webp',
          '/media/rooms/prince/20260401_091900.webp',
        ],
        features: [
          { icon: '🤴', label: 'Prince Suite', detail: 'Generous spacing' },
          { icon: '🛋️', label: 'Lounge Area', detail: 'Designer seating' },
          { icon: '🚿', label: 'Stone Bath', detail: 'Modern finishes' },
          { icon: '🌆', label: 'City Views', detail: 'Dodoma skyline' },
        ],
      },
      queen: {
        title: 'Royal Queen Suite',
        category: 'ROYAL · QUEEN · TZS 60,000 / NIGHT',
        priceTzs: 60000,
        desc: 'Elegant design, fine furniture, private balcony views, and spa-inspired bathroom finishes tailored for memorable Dodoma stays.',
        ytId: 'nyjKFixFnhg',
        images: [
          '/media/rooms/queen/20260401_100005.webp',
          '/media/rooms/queen/20260401_095943.webp',
          '/media/rooms/queen/20260401_095940.webp',
          '/media/rooms/queen/20260401_100012.webp',
          '/media/rooms/queen/20260401_100023.webp',
          '/media/rooms/queen/20260401_100029.webp',
          '/media/rooms/queen/20260401_100044.webp',
          '/media/rooms/queen/20260401_100054.webp',
          '/media/rooms/queen/20260401_100103.webp',
          '/media/rooms/queen/20260401_100108.webp',
          '/media/rooms/queen/20260401_100127.webp',
          '/media/rooms/queen/20260401_100131.webp',
        ],
        features: [
          { icon: '👸', label: 'Queen Suite', detail: 'Luxury balcony' },
          { icon: '🌅', label: 'Balcony View', detail: 'Sunrise vista' },
          { icon: '🛁', label: 'Spa Bath', detail: 'Rainfall shower' },
          { icon: '✨', label: 'Futuristic', detail: 'State-of-the-art' },
        ],
      },
    },
    mbeya: {
      standard: {
        title: 'Highland Standard Room',
        category: 'STANDARD · TZS 25,000 / NIGHT',
        priceTzs: 25000,
        desc: 'Cozy, quiet accommodation ideal for solo travelers and short Southern Highlands stopovers with steaming 24/7 hot showers and guarded parking.',
        ytId: 'blzjlsjTw6Q',
        images: [
          '/media/rooms/standard/20260401_093044.webp',
          '/media/rooms/standard/20260401_093109.webp',
          '/media/rooms/standard/20260401_093135.webp',
        ],
        features: [
          { icon: '🛏️', label: 'Cozy Bed', detail: 'Fresh crisp linens' },
          { icon: '♨️', label: 'Hot Shower', detail: '24/7 warm water' },
          { icon: '🔒', label: 'Secure Compound', detail: '24/7 guarded' },
          { icon: '☕', label: 'Room Service', detail: 'Highland tea & dining' },
        ],
      },
      comfort: {
        title: 'Highland Comfort Room',
        category: 'COMFORT · TZS 30,000 / NIGHT',
        priceTzs: 30000,
        desc: 'Spacious double rooms featuring handcrafted furniture, smart TV, fast Wi-Fi, and tranquil courtyard access at 4C4P+69 Mbeya.',
        ytId: '_TaRgT4yQoU',
        images: [
          '/media/tour/IMG-20260330-WA0013.webp',
          '/media/rooms/executive/20260401_092037.webp',
          '/media/rooms/executive/20260401_092100.webp',
          '/media/tour/IMG-20260330-WA0019.webp',
        ],
        features: [
          { icon: '🛏️', label: 'King Comfort', detail: 'Orthopedic mattress' },
          { icon: '📶', label: 'High-Speed Wi-Fi', detail: 'Work & streaming' },
          { icon: '🚿', label: 'Private En-Suite', detail: 'Modern stone bath' },
          { icon: '🚗', label: 'Free Parking', detail: 'Guarded courtyard' },
        ],
      },
      executive: {
        title: 'Mbeya Executive Suite',
        category: 'EXECUTIVE · TZS 35,000 / NIGHT',
        priceTzs: 35000,
        desc: 'Our flagship Mbeya rooms with expanded floor space, dedicated executive workspace, lounge seating, and quiet highland serenity.',
        ytId: 'JHUKVRfeGuU',
        images: [
          '/media/rooms/prince/20260401_091329.webp',
          '/media/rooms/prince/20260401_091430.webp',
          '/media/rooms/prince/20260401_091519.webp',
          '/media/tour/IMG-20260330-WA0018.webp',
        ],
        features: [
          { icon: '👑', label: 'Premier Space', detail: 'Expanded suite' },
          { icon: '💼', label: 'Executive Desk', detail: 'Business ready' },
          { icon: '🛁', label: 'Luxury Bath', detail: 'Premium fixtures' },
          { icon: '🍽️', label: 'Dining Access', detail: 'In-room service' },
        ],
      },
    },
    dar: {
      standard: {
        title: 'Coastal Standard Room',
        category: 'STANDARD · TZS 35,000 – 40,000 / NIGHT',
        priceTzs: 40000,
        desc: 'Cool, whisper-quiet air-conditioned comfort minutes from Julius Nyerere International Airport — tailored for rapid transit and coastal rests.',
        ytId: 'blzjlsjTw6Q',
        images: [
          '/media/rooms/standard/20260401_093044.webp',
          '/media/rooms/standard/20260401_093109.webp',
          '/media/tour/IMG-20260330-WA0015.webp',
        ],
        features: [
          { icon: '✈️', label: 'Near JNIA Airport', detail: 'Airport Rd corridor' },
          { icon: '❄️', label: 'Full Split AC', detail: 'Coastal cooling' },
          { icon: '🚿', label: 'Private Bath', detail: 'Refreshing rain shower' },
          { icon: '🕐', label: '24/7 Check-In', detail: 'Late flights welcome' },
        ],
      },
      executive: {
        title: 'Dar Executive Room',
        category: 'EXECUTIVE · TZS 45,000 / NIGHT',
        priceTzs: 45000,
        desc: 'Refined business accommodation with dedicated workspace, sound-insulated finishes, crisp AC, and seamless late-night reception check-in.',
        ytId: '_TaRgT4yQoU',
        images: [
          '/media/rooms/executive/20260401_092037.webp',
          '/media/rooms/executive/20260401_092116.webp',
          '/media/rooms/executive/20260401_092235.webp',
          '/media/rooms/executive/20260401_092330.webp',
        ],
        features: [
          { icon: '💼', label: 'Business Ready', detail: 'Dedicated workspace' },
          { icon: '❄️', label: 'Whisper AC', detail: 'Climate control' },
          { icon: '🛏️', label: 'King Bedding', detail: 'Restorative sleep' },
          { icon: '🍽️', label: 'Kitchen & Bar', detail: 'Fresh Swahili cuisine' },
        ],
      },
      deluxe: {
        title: 'Dar Deluxe Suite',
        category: 'DELUXE · TZS 50,000 – 60,000 / NIGHT',
        priceTzs: 55000,
        desc: 'Our finest 1st Floor coastal suites (Ax730 & Ax740) offering generous living area, stone-and-glass luxury bath finishes, and airport proximity.',
        ytId: 'zT-iayLN3OM',
        images: [
          '/media/rooms/king/20260401_093636.webp',
          '/media/rooms/king/20260401_093719.webp',
          '/media/rooms/queen/20260401_100005.webp',
          '/media/rooms/queen/20260401_100023.webp',
        ],
        features: [
          { icon: '💎', label: 'Deluxe Suite', detail: '1st floor privacy' },
          { icon: '🛋️', label: 'Extra Space', detail: 'Lounge & wardrobe' },
          { icon: '🛁', label: 'Spa Bathroom', detail: 'Stone & glass' },
          { icon: '✈️', label: 'Express Transit', detail: 'Airport Rd access' },
        ],
      },
    },
  };

  const roomData = roomDataSets[branchSlug] || roomDataSets.dodoma;

  const preloadedSet = new Set();
  function warmImage(src) {
    if (!src) return;
    const verSrc = withMediaVer(src);
    if (preloadedSet.has(verSrc)) return;
    preloadedSet.add(verSrc);
    const img = new Image();
    img.decoding = 'async';
    img.src = verSrc;
  }

  function navigateTo(index) {
    if (!currentImages.length) return;
    currentIndex = ((index % currentImages.length) + currentImages.length) % currentImages.length;
    const targetSrc = currentImages[currentIndex];
    heroImage.src = withMediaVer(targetSrc);
    heroImage.style.opacity = '1';
    heroCounter.textContent = `${currentIndex + 1} / ${currentImages.length}`;
    thumbStrip.querySelectorAll('.thumb-item').forEach((t, i) => t.classList.toggle('active', i === currentIndex));
    const activeThumb = thumbStrip.querySelector('.thumb-item.active');
    if (activeThumb) activeThumb.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'center' });
    // Preload adjacent gallery frames silently for 0ms next/prev switches
    const nextIdx = (currentIndex + 1) % currentImages.length;
    const prevIdx = (currentIndex - 1 + currentImages.length) % currentImages.length;
    warmImage(currentImages[nextIdx]);
    warmImage(currentImages[prevIdx]);
  }

  function updateDisplay(roomKey) {
    const data = roomData[roomKey];
    if (!data) return;
    activeKey = roomKey;

    const displayArea = document.querySelector('.explorer-content');
    title.textContent = data.title;
    desc.textContent = data.desc;
    categoryBadge.textContent = data.category;

    const featuresEl = document.getElementById('roomFeatures');
    featuresEl.innerHTML = data.features.map(f => `
      <div class="room-feature">
        <span class="feature-icon">${f.icon}</span>
        <div>
          <span class="feature-label">${f.label}</span>
          <span class="feature-detail">${f.detail}</span>
        </div>
      </div>
    `).join('');

    imageCountEl.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
      <span>${data.images.length} Photos</span> &middot;
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="5 3 19 12 5 21 5 3"/></svg>
      <span>1 Video Tour</span>
    `;

    const videoContainer = document.getElementById('explorerVideoContainer');
    if (data.ytId && videoContainer) {
      const firstImg = data.images[0] || '';
      const posterThumb = withMediaVer(firstImg ? firstImg.replace(/\.webp$/, '-thumb.webp') : '');
      const posterFull = withMediaVer(firstImg);
      videoContainer.classList.remove('playing');
      videoContainer.innerHTML = `
        <div class="yt-responsive-wrap">
          <div class="video-overlay" role="button" tabindex="0" aria-label="Play suite video walkthrough" data-yt-play="explorerVideoContainer:${data.ytId}">
            ${posterThumb ? `<img class="video-poster-img" src="${posterThumb}" data-fallback-src="${posterFull}" loading="eager" decoding="async" alt="">` : ''}
            <div class="play-icon-custom" aria-hidden="true">▶</div>
          </div>
          <div class="yt-player-container"></div>
        </div>
      `;
      const pImg = videoContainer.querySelector('.video-poster-img');
      if (pImg && posterFull) {
        pImg.addEventListener('error', () => { if (pImg.src !== posterFull) pImg.src = posterFull; }, { once: true });
      }
    }

    currentImages = data.images;
    currentIndex = 0;

    thumbStrip.innerHTML = '';
    data.images.forEach((imgSrc, idx) => {
      const thumb = document.createElement('button');
      thumb.type = 'button';
      thumb.className = 'thumb-item' + (idx === 0 ? ' active' : '');
      thumb.setAttribute('aria-label', `${data.title} - Photo ${idx + 1}`);
      const img = document.createElement('img');
      const fullHd = withMediaVer(imgSrc);
      const thumbHd = withMediaVer(imgSrc.replace(/\.webp$/, '-thumb.webp'));
      img.src = thumbHd;
      img.loading = idx < 4 ? 'eager' : 'lazy';
      img.decoding = 'async';
      img.onerror = () => { if (img.src !== fullHd) img.src = fullHd; };
      img.alt = `${data.title} - Photo ${idx + 1}`;
      thumb.appendChild(img);
      thumb.addEventListener('click', () => navigateTo(idx));
      thumbStrip.appendChild(thumb);
    });

    if (data.images.length > 0) {
      heroImage.src = withMediaVer(data.images[0]);
      heroImage.style.opacity = '1';
      heroCounter.textContent = `1 / ${data.images.length}`;
      if (data.images[1]) warmImage(data.images[1]);
    }

    refreshBookButtonLabel();
    if (displayArea) {
      displayArea.style.opacity = '1';
      displayArea.style.transform = 'none';
    }
  }

  function refreshBookButtonLabel() {
    if (!bookRoomBtn) return;
    const liveAvail = window.__LATEST_BRANCH_AVAIL;
    const tier = liveAvail?.tiers?.find(t => t.slug === activeKey);
    const data = roomData[activeKey];
    if (tier) {
      bookRoomBtn.textContent = tier.availableCount > 0
        ? `Book ${data?.title || tier.name} →`
        : `${data?.title || tier.name} — Sold Out for Dates`;
      bookRoomBtn.disabled = tier.availableCount <= 0;
      bookRoomBtn.style.opacity = tier.availableCount <= 0 ? '0.5' : '';
    } else {
      bookRoomBtn.textContent = 'Book This Room Instantly →';
      bookRoomBtn.disabled = false;
      bookRoomBtn.style.opacity = '';
    }
  }

  window.addEventListener('ilongostan:branch-availability-loaded', refreshBookButtonLabel);

  if (prevBtn) prevBtn.addEventListener('click', () => navigateTo(currentIndex - 1));
  if (nextBtn) nextBtn.addEventListener('click', () => navigateTo(currentIndex + 1));

  if (fullscreenBtn) {
    fullscreenBtn.addEventListener('click', () => {
      const lightbox = document.getElementById('lightbox');
      const lightboxImg = lightbox?.querySelector('.lightbox-img');
      if (lightbox && lightboxImg && currentImages[currentIndex]) {
        lightboxImg.src = currentImages[currentIndex];
        lightbox.classList.add('active');
        acquireSiteScrollLock('lightbox');
      }
    });
  }

  if (bookRoomBtn) {
    bookRoomBtn.addEventListener('click', e => {
      e.preventDefault();
      const liveAvail = window.__LATEST_BRANCH_AVAIL;
      const tier = liveAvail?.tiers?.find(t => t.slug === activeKey);
      if (tier && tier.availableCount <= 0) return;
      const chosenRoom = tier?.availableRooms?.[0];
      const data = roomData[activeKey];
      const ci = document.getElementById('availCheckIn')?.value || window.IlongostanBooking.todayIso();
      const co = document.getElementById('availCheckOut')?.value || window.IlongostanBooking.addDaysIso(ci, 1);
      const msDiff = Date.parse(`${co}T12:00:00Z`) - Date.parse(`${ci}T12:00:00Z`);
      const nights = Number.isFinite(msDiff) && msDiff > 0 ? Math.max(1, Math.round(msDiff / 86400000)) : 1;
      const urlParams = new URLSearchParams(window.location.search);
      const prefill = window.IlongostanPass?.getGuestPrefill?.();
      const guestsCount = Math.max(1, Math.min(4, Math.round(Number(urlParams.get('guests') || prefill?.defaultGuests || 2) || 2)));

      window.IlongostanBooking.openBookingModal({
        hotelSlug: branchSlug,
        hotelName: liveAvail?.hotel?.name || `Ilongostan Lodge ${branchSlug}`,
        hotelAddress: liveAvail?.hotel?.address || '',
        hotelPhone: liveAvail?.hotel?.phone || '0744306626',
        hotelWhatsapp: liveAvail?.hotel?.whatsapp || '255744306626',
        roomTypeSlug: activeKey,
        roomTypeName: data?.title || 'Room',
        roomId: chosenRoom?.id || '',
        roomName: chosenRoom?.name || '',
        checkInDate: ci,
        checkOutDate: co,
        nights,
        guestsCount,
        pricePerNightTzs: chosenRoom?.priceTzs || data?.priceTzs || 40000,
      });
    });
  }

  document.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (document.getElementById('iloBookingModalBackdrop')?.classList.contains('open')) return;
    if (document.getElementById('lightbox')?.classList.contains('active')) return;
    const rect = explorerContainer.getBoundingClientRect();
    if (rect.top < window.innerHeight && rect.bottom > 0) {
      if (e.key === 'ArrowLeft') navigateTo(currentIndex - 1);
      if (e.key === 'ArrowRight') navigateTo(currentIndex + 1);
    }
  });

  tabs.forEach(tab => {
    tab.addEventListener('click', () => {
      tabs.forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      updateDisplay(tab.dataset.room);
    });
  });

  // Hydrate immediately so Room Explorer dimensions & thumbs are locked from frame 1
  updateDisplay(activeKey);
}

function initFaqAccordion() {
  document.querySelectorAll('.faq-q').forEach(btn => {
    btn.addEventListener('click', () => {
      const item = btn.closest('.faq-item');
      if (!item) return;
      const isOpen = item.classList.toggle('open');
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
  });
}

function initInteractiveDelegation() {
  const triggerAction = (target) => {
    const mapBtn = target.closest?.('[data-switch-map]');
    if (mapBtn) {
      switchMap(mapBtn.getAttribute('data-switch-map'));
      return true;
    }
    const ytBtn = target.closest?.('[data-yt-play]');
    if (ytBtn) {
      const spec = ytBtn.getAttribute('data-yt-play') || '';
      const sep = spec.indexOf(':');
      if (sep > 0) {
        playYoutube(spec.slice(0, sep), spec.slice(sep + 1));
        return true;
      }
    }
    return false;
  };
  document.addEventListener('click', e => {
    triggerAction(e.target);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      if (e.target.closest?.('[data-switch-map], [data-yt-play]')) {
        e.preventDefault();
        triggerAction(e.target);
      }
    }
  });
}

function initWhatsAppConcierge() {
  if (document.querySelector('.wa-concierge-fab')) return;
  const branchSlug = document.getElementById('liveBranchAvailability')?.dataset?.hotelSlug || '';
  const map = {
    dodoma: { phone: '255744306626', label: 'Dodoma Reception' },
    mbeya: { phone: '255767306626', label: 'Mbeya Reception' },
    dar: { phone: '255759306656', label: 'Dar es Salaam Reception' },
  };
  const cfg = map[branchSlug] || { phone: '255744306626', label: 'Reception' };
  const text = encodeURIComponent(`Hello ${cfg.label} at Ilongostan Lodge, I would like assistance with my reservation.`);
  const a = document.createElement('a');
  a.className = 'wa-concierge-fab';
  a.href = `https://wa.me/${cfg.phone}?text=${text}`;
  a.target = '_blank';
  a.rel = 'noopener';
  a.setAttribute('aria-label', 'Chat on WhatsApp');
  a.title = 'WhatsApp';
  a.innerHTML = `<svg aria-hidden="true" viewBox="0 0 32 32" fill="currentColor"><path d="M19.11 17.205c-.372 0-1.088 1.39-1.518 1.39a.63.63 0 0 1-.315-.1c-.802-.402-1.504-.817-2.163-1.447-.545-.516-1.146-1.29-1.46-1.963a.426.426 0 0 1-.073-.215c0-.33.99-.945.99-1.49 0-.143-.73-2.09-.832-2.335-.143-.372-.214-.487-.6-.487-.187 0-.36-.043-.53-.043-.302 0-.53.115-.746.315-.688.645-1.032 1.318-1.06 2.264v.114c-.015.99.472 1.977 1.017 2.78 1.23 1.82 2.506 3.41 4.554 4.34.616.287 2.035.888 2.722.888.817 0 2.15-.515 2.478-1.318.13-.33.244-.73.244-1.088 0-.058 0-.144-.03-.215-.1-.172-2.434-1.39-2.678-1.39zm-2.908 7.593c-1.747 0-3.48-.53-4.942-1.49L7.793 24.41l1.132-3.337a8.955 8.955 0 0 1-1.72-5.272c0-4.955 4.04-8.995 8.997-8.995S25.2 10.845 25.2 15.8c0 4.958-4.04 8.998-8.998 8.998zm0-19.798c-5.96 0-10.8 4.842-10.8 10.8 0 1.964.53 3.898 1.546 5.574L5 27.176l5.974-1.92a10.807 10.807 0 0 0 16.03-9.455c0-5.958-4.842-10.8-10.802-10.8z"/></svg>`;
  document.body.appendChild(a);

  const footer = document.querySelector('footer');
  let rafPending = false;
  const syncVisibility = () => {
    rafPending = false;
    const docEl = document.documentElement;
    const scrollH = Math.max(docEl.scrollHeight || 0, document.body.scrollHeight || 0);
    const viewH = window.innerHeight || docEl.clientHeight || 800;
    const scrollY = window.scrollY || window.pageYOffset || 0;
    const scrollable = scrollH > viewH + 40;
    const nearBottom = (scrollY + viewH) >= (scrollH - 220);
    const footerVisible = footer ? footer.getBoundingClientRect().top < (viewH - 40) : false;
    const show = !scrollable || (scrollY > 80 && (nearBottom || footerVisible));
    a.classList.toggle('is-visible', show);
  };
  const scheduleSync = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(syncVisibility);
  };
  window.addEventListener('scroll', scheduleSync, { passive: true });
  window.addEventListener('resize', scheduleSync, { passive: true });
  if ('IntersectionObserver' in window && footer) {
    let sawFirstCheck = false;
    const fabObs = new IntersectionObserver(entries => {
      const hit = entries.some(e => e.isIntersecting);
      if (!sawFirstCheck) {
        sawFirstCheck = true;
        if (!hit) return;
      }
      scheduleSync();
    }, { rootMargin: '40px 0px' });
    fabObs.observe(footer);
  }
}

function switchMap(branch) {
  const mapFrame = document.getElementById('mainContactMap');
  const items = document.querySelectorAll('.contact-item');
  if (!mapFrame) return;

  const maps = {
    dodoma: 'https://maps.google.com/maps?q=-6.1604759,35.7479078+(Ilongostan+Lodge+Dodoma)&t=&z=16&ie=UTF8&iwloc=B&output=embed',
    dar: 'https://maps.google.com/maps?q=-6.8724553,39.2244762+(Ilongostan+Lodge+Dar+es+Salaam)&t=&z=16&ie=UTF8&iwloc=B&output=embed',
    mbeya: 'https://maps.google.com/maps?q=-8.89448,33.43341+(Ilongostan+Lodge+Mbeya)&t=&z=16&ie=UTF8&iwloc=B&output=embed',
  };

  mapFrame.removeAttribute('data-lazy-src');
  mapFrame.src = maps[branch] || maps.dodoma;
  mapFrame.style.opacity = '1';

  items.forEach(item => {
    item.classList.remove('active');
    if (item.dataset.location === branch) item.classList.add('active');
  });
}
window.switchMap = switchMap;

function initLazyMaps() {
  const frames = document.querySelectorAll('iframe[data-lazy-src]');
  if (!frames.length) return;
  const loadFrame = el => {
    const targetSrc = el.getAttribute('data-lazy-src');
    if (!targetSrc) return;
    el.removeAttribute('data-lazy-src');
    if (!el.getAttribute('src')) el.setAttribute('src', targetSrc);
  };
  if (!('IntersectionObserver' in window)) {
    frames.forEach(loadFrame);
    return;
  }
  const obs = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      obs.unobserve(entry.target);
      loadFrame(entry.target);
    });
  }, { rootMargin: '350px 0px' });
  frames.forEach(f => obs.observe(f));
}

function initResponsiveUI() {
  // Handled cleanly via CSS media queries without triggering full-body class relayout
}

function initNavbar() {
  const navbar = document.querySelector('.navbar');
  const navToggle = document.querySelector('.nav-toggle');
  const navLinks = document.querySelector('.nav-links');
  const navOverlay = document.querySelector('.nav-overlay');

  if (navbar) {
    const syncNavbar = () => {
      navbar.classList.toggle('scrolled', (window.scrollY || window.pageYOffset || 0) > 50);
    };
    syncNavbar();
    window.addEventListener('scroll', syncNavbar, { passive: true });
  }

  function closeMobileMenu() {
    navToggle?.classList.remove('active');
    navLinks?.classList.remove('open');
    navOverlay?.classList.remove('active');
    navToggle?.setAttribute('aria-expanded', 'false');
    releaseSiteScrollLock('nav');
  }

  if (navToggle && navLinks) {
    navToggle.setAttribute('aria-expanded', 'false');
    navToggle.addEventListener('click', () => {
      const opening = !navLinks.classList.contains('open');
      navToggle.classList.toggle('active', opening);
      navLinks.classList.toggle('open', opening);
      navOverlay?.classList.toggle('active', opening);
      navToggle.setAttribute('aria-expanded', opening ? 'true' : 'false');
      if (opening) acquireSiteScrollLock('nav');
      else releaseSiteScrollLock('nav');
    });

    window.addEventListener('pageshow', (e) => {
      if (e.persisted) closeMobileMenu();
    });
    navOverlay?.addEventListener('click', closeMobileMenu);
    navLinks.querySelectorAll('a').forEach(link => {
      link.addEventListener('click', closeMobileMenu);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && navLinks.classList.contains('open')) {
        if (document.getElementById('iloBookingModalBackdrop')?.classList.contains('open')) return;
        if (document.getElementById('lightbox')?.classList.contains('active')) return;
        closeMobileMenu();
      }
    });
  }
}

function initBackToTop() {
  const btn = document.getElementById('backToTop');
  if (!btn) return;
  const syncVisibility = () => {
    const show = window.scrollY > 400;
    btn.classList.toggle('visible', show);
  };
  window.addEventListener('scroll', syncVisibility, { passive: true });
  btn.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

function initScrollReveal() {
  document.querySelectorAll('.reveal, .reveal-left, .reveal-right, .reveal-scale').forEach(el => {
    el.classList.add('revealed');
  });
}

function initParticles() {
  const container = document.querySelector('.hero-particles');
  if (!container) return;
  if (window.matchMedia?.('(max-width: 768px)').matches || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < 12; i++) {
    const p = document.createElement('div');
    p.className = 'particle';
    p.style.left = Math.random() * 100 + '%';
    p.style.animationDelay = Math.random() * 5 + 's';
    fragment.appendChild(p);
  }
  container.appendChild(fragment);
}

// Preloader dismissal is handled non-blockingly by dismissPreloader().

function initSmoothScroll() {
  document.querySelectorAll('a[href^="#"]').forEach(anchor => {
    anchor.addEventListener('click', function (e) {
      const href = this.getAttribute('href');
      if (href === '#quick-book') return;
      if (href && href.startsWith('#') && href.length > 1) {
        e.preventDefault();
        const target = document.querySelector(href);
        if (target) {
          const y = target.getBoundingClientRect().top + (window.scrollY || window.pageYOffset || 0) - 80;
          window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
        }
      }
    });
  });
}

function initAboutExploreChooser() {
  const btn = document.getElementById('aboutExploreBtn');
  const menu = document.getElementById('aboutExploreMenu');
  if (!btn || !menu) return;

  const setOpen = open => {
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };

  btn.addEventListener('click', () => {
    setOpen(menu.hidden);
  });

  document.addEventListener('click', e => {
    if (menu.hidden) return;
    if (!menu.contains(e.target) && !btn.contains(e.target)) {
      setOpen(false);
    }
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !menu.hidden) {
      setOpen(false);
      btn.focus?.();
    }
  });
}

function initCounterAnimation() {
  const counters = document.querySelectorAll('[data-count]');
  counters.forEach(el => {
    const val = (el.dataset.count || '') + (el.dataset.suffix || '');
    if (val && (!el.textContent || el.textContent.trim() === '0')) {
      el.textContent = val;
    }
  });
}
