/** Extensions of the audio and video files offered for import. */
export const mediaTypes = ['mp3','flac','wav','m4a','aac','ogg','oga','opus','wma','aif','aiff','alac','ape','wv','tta','tak','mpc','dsf',
  'mp2','ac3','m4b','mka','mp4','m4v','mov','mkv','webm','avi','wmv','3gp']
export const mediaAccept = mediaTypes.map(type=>'.'+type).join()
