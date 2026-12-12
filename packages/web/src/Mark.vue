<template>
  <svg viewBox="0 0 44 44" fill="none" class="pme-mark" aria-hidden="true">
    <g stroke="currentColor" stroke-width="1.75">
      <path v-for="i in 9" :key="i" :transform="'rotate('+40*i+' 22 22)'" d="M23 18C17 13 14 5 23 3C34 2 36 17 27 24" />
    </g>
    <circle cx="22" cy="22" r="2.6" fill="var(--copper)" />
  </svg>
</template>
