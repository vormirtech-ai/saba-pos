/**
 * The restaurant's Supabase project. Fill both in once, and every phone that
 * opens this site signs in to the same restaurant. Leave them empty and each
 * browser keeps its own till, as before.
 *
 * The anon key is meant to be public: with the setup SQL it opens nothing
 * until somebody signs in. Never put the service_role (secret) key here.
 */
export const CLOUD = {
  url: 'https://yrateurxgsvdoddaijlb.supabase.co',
  key: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InlyYXRldXJ4Z3N2ZG9kZGFpamxiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTg3MjU0MjUsImV4cCI6MjExNDMwMTQyNX0.O411rzvFASPXPsjvn72rcaRs9tBbAHjom4a5zFTS-o8',
};
