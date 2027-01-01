# shellcheck shell=bash
# Chooses where photos and off-site backups are kept. Sourced on the GitHub runner by deploy.yml,
# deploy-dev.yml and run-photo-store.sh BEFORE anything reaches a server: a missing secret stops here.
# Prints names and on/off only, never a value.
#   PHOTOS_MAIN=aws    main store = Amazon S3 (Mumbai), second = Cloudflare R2 (read only)
#   anything else      main store = Cloudflare R2, as always; second = Amazon S3 once its secrets exist
# The main store uses the settings every version knows (S3_* and R2_*), the second one PHOTOS2_*.

AWS_S3_ENDPOINT=https://s3.ap-south-1.amazonaws.com
AWS_S3_REGION=ap-south-1

missing_of() { local v; for v in "$@"; do [ -n "${!v:-}" ] || printf ' %s' "$v"; done; }

# Needed when photos are copied to Cloudflare, whichever store is the main one.
export CLOUDFLARE_WRITE_KEY_ID="${R2_ACCESS_KEY_ID:-}" CLOUDFLARE_WRITE_SECRET="${R2_SECRET_ACCESS_KEY:-}"
export S3_ENDPOINT='' S3_REGION='' PHOTOS2_ENDPOINT='' PHOTOS2_REGION='' PHOTOS2_BUCKET='' PHOTOS2_KEY_ID='' PHOTOS2_SECRET=''

if [ "${PHOTOS_MAIN:-}" = aws ]; then
  missing="$(missing_of AWS_PHOTOS_KEY_ID AWS_PHOTOS_SECRET AWS_PHOTOS_BUCKET R2_ACCOUNT_ID R2_BUCKET_NAME R2_READ_KEY_ID R2_READ_SECRET)"
  if [ -n "$missing" ]; then
    echo "::error::Photos are set to AWS but these secrets are empty:$missing. Nothing was changed on the server."
    exit 1
  fi
  PHOTOS2_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" PHOTOS2_REGION=auto
  PHOTOS2_BUCKET="$R2_BUCKET_NAME" PHOTOS2_KEY_ID="$R2_READ_KEY_ID" PHOTOS2_SECRET="$R2_READ_SECRET"
  S3_ENDPOINT="$AWS_S3_ENDPOINT" S3_REGION="$AWS_S3_REGION"
  export R2_ACCESS_KEY_ID="$AWS_PHOTOS_KEY_ID" R2_SECRET_ACCESS_KEY="$AWS_PHOTOS_SECRET" R2_BUCKET_NAME="$AWS_PHOTOS_BUCKET"
  echo "Photos: main store = aws, second store = cloudflare (read only)"
else
  missing="$(missing_of AWS_PHOTOS_KEY_ID AWS_PHOTOS_SECRET AWS_PHOTOS_BUCKET)"
  if [ -z "$missing" ]; then
    PHOTOS2_ENDPOINT="$AWS_S3_ENDPOINT" PHOTOS2_REGION="$AWS_S3_REGION"
    PHOTOS2_BUCKET="$AWS_PHOTOS_BUCKET" PHOTOS2_KEY_ID="$AWS_PHOTOS_KEY_ID" PHOTOS2_SECRET="$AWS_PHOTOS_SECRET"
    echo "Photos: main store = cloudflare, second store = aws (read only)"
  else
    echo "Photos: main store = cloudflare, second store = off (empty:$missing)"
  fi
fi

missing="$(missing_of AWS_BACKUP_KEY_ID AWS_BACKUP_SECRET AWS_BACKUP_BUCKET BACKUP_PASSWORD)"
if [ -n "$missing" ]; then
  export BACKUP_S3_BUCKET='' BACKUP_S3_KEY_ID='' BACKUP_S3_SECRET='' BACKUP_PASSWORD=''
  echo "Off-site backup: OFF (empty:$missing)"
else
  # These characters change meaning in the server's .env file: the backup could never be opened again.
  if [[ "$BACKUP_PASSWORD" =~ [^A-Za-z0-9_.~%+/=@:,-] ]]; then
    echo "::error::BACKUP_PASSWORD may hold only letters, digits and _ . ~ % + / = @ : , - . Nothing was changed on the server."
    exit 1
  fi
  export BACKUP_S3_BUCKET="$AWS_BACKUP_BUCKET" BACKUP_S3_KEY_ID="$AWS_BACKUP_KEY_ID" BACKUP_S3_SECRET="$AWS_BACKUP_SECRET"
  echo "Off-site backup: on"
fi
