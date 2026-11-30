import { useEffect, useMemo, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { useGoogleReCaptcha } from 'react-google-recaptcha-v3';
import { ArrowLeft, Send, User, ShieldCheck, Trash2, Tag, X } from 'lucide-react';
import { Header } from '@/components/Header';
import { VoteButton } from '@/components/VoteButton';
import { StatusSelect } from '@/components/StatusSelect';
import { ReleaseTargetBadges } from '@/components/ReleaseTargetBadges';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Card, CardContent } from '@/components/ui/card';
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { OfflineState } from '@/components/OfflineState';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useTranslation } from '@/hooks/useTranslation';
import { useApp } from '@/contexts/AppContext';
import { useApp as useAppData } from '@/hooks/useApps';
import { useFeedbackItem, useVotedItems, useVote, useUpdateFeedbackStatus, useDeleteFeedback } from '@/hooks/useFeedback';
import { useComments, useCreateComment, useCreateUserComment, useDeleteComment } from '@/hooks/useComments';
import { useAttachments, useDeleteAttachment } from '@/hooks/useAttachments';
import { useAssignFeedbackRelease, useFeedbackReleaseTargets, useRemoveFeedbackReleaseTarget } from '@/hooks/useReleases';
import { useToast } from '@/hooks/use-toast';
import { FeedbackStatus } from '@/types';
import { formatDistanceToNow } from 'date-fns';
import { de, enUS } from 'date-fns/locale';
import { normalizePlatformLabel } from '@/lib/platforms';
import { RichText } from '@/components/RichText';
import { ItemKeyLabel } from '@/components/ItemKeyLabel';

export default function FeedbackDetail() {
  const { slug, id } = useParams<{ slug: string; id: string }>();
  const navigate = useNavigate();
  const { t, language } = useTranslation();
  const { isAdmin } = useApp();
  const { toast } = useToast();
  const { executeRecaptcha } = useGoogleReCaptcha();
  
  const { data: app, isLoading: appLoading, error: appError, fetchStatus: appFetchStatus, refetch: refetchApp } = useAppData(slug);
  const { data: item, isLoading: itemLoading, error: itemError, status: itemStatus, fetchStatus: itemFetchStatus, refetch: refetchItem } = useFeedbackItem(id, app);
  const { data: comments, isLoading: commentsLoading, error: commentsError, fetchStatus: commentsFetchStatus, refetch: refetchComments } = useComments(item?.id);
  const { data: attachments } = useAttachments(item?.id);
  const { data: releaseTargets = [] } = useFeedbackReleaseTargets(item?.id);
  const { data: votedItems } = useVotedItems();
  const vote = useVote();
  const updateStatus = useUpdateFeedbackStatus();
  const assignFeedbackRelease = useAssignFeedbackRelease();
  const removeFeedbackReleaseTarget = useRemoveFeedbackReleaseTarget();
  const createComment = useCreateComment();
  const createUserComment = useCreateUserComment();
  const deleteFeedback = useDeleteFeedback();
  const deleteComment = useDeleteComment();
  const deleteAttachment = useDeleteAttachment();
  
  const [newComment, setNewComment] = useState('');
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteCommentId, setDeleteCommentId] = useState<string | null>(null);
  const [releaseVersionInput, setReleaseVersionInput] = useState('');
  const [releasePlatformInput, setReleasePlatformInput] = useState('');
  
  // User comment form state
  const [userEmail, setUserEmail] = useState('');
  const [notifyOnReply, setNotifyOnReply] = useState(true);
  const [isSubmittingUserComment, setIsSubmittingUserComment] = useState(false);

  const dateLocale = language === 'de' ? de : enUS;
  const releasePlatformOptions = useMemo(() => {
    if (!app?.platforms || app.platforms.length === 0) return ['web'];
    return app.platforms.length > 1 ? ['all', ...app.platforms] : [...app.platforms];
  }, [app?.platforms]);

  useEffect(() => {
    if (!releasePlatformOptions.length) return;
    setReleasePlatformInput((prev) => prev || releasePlatformOptions[0]);
  }, [releasePlatformOptions]);

  const handleVote = () => {
    if (!item || votedItems?.has(item.id)) return;
    vote.mutate(item.id);
  };

  const handleStatusChange = (status: FeedbackStatus) => {
    if (!item || !app) return;
    updateStatus.mutate({ 
      id: item.id, 
      status,
      appName: app.name,
      appSlug: app.slug,
      appKey: app.item_key,
    });
  };

  const handleAddComment = async () => {
    if (!item || !newComment.trim() || !app) return;
    
    await createComment.mutateAsync({
      feedback_id: item.id,
      content: newComment.trim(),
      is_admin: isAdmin,
      appName: app.name,
      appSlug: app.slug,
      appKey: app.item_key,
    });
    setNewComment('');
  };

  const handleAddUserComment = async () => {
    if (!item || !newComment.trim() || !userEmail.trim()) return;
    
    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(userEmail.trim())) {
      toast({
        title: 'Invalid email',
        description: 'Please enter a valid email address',
        variant: 'destructive',
      });
      return;
    }
    
    if (!executeRecaptcha) {
      toast({
        title: 'Error',
        description: 'reCAPTCHA not ready. Please try again.',
        variant: 'destructive',
      });
      return;
    }
    
    setIsSubmittingUserComment(true);
    
    try {
      // Get reCAPTCHA token
      const token = await executeRecaptcha('submit_comment');
      
      await createUserComment.mutateAsync({
        feedback_id: item.id,
        content: newComment.trim(),
        commenter_email: userEmail.trim(),
        notify_on_reply: notifyOnReply,
        recaptcha_token: token,
      });
      
      toast({ title: t('commentSubmitted') });
      setNewComment('');
      // Keep email for convenience if they want to comment again
    } catch (error) {
      const message = (error as Error).message;
      if (message === 'CAPTCHA_FAILED') {
        toast({
          title: t('captchaFailed'),
          variant: 'destructive',
        });
      } else {
        toast({
          title: 'Error',
          description: message,
          variant: 'destructive',
        });
      }
    } finally {
      setIsSubmittingUserComment(false);
    }
  };

  const handleDeleteFeedback = async () => {
    if (!item) return;
    
    try {
      await deleteFeedback.mutateAsync(item.id);
      toast({ title: t('feedbackDeleted') });
      navigate(`/app/${slug}`);
    } catch (error) {
      toast({
        title: 'Error',
        description: (error as Error).message,
        variant: 'destructive',
      });
    }
    setDeleteDialogOpen(false);
  };

  const getStatusLabel = (status: FeedbackStatus) => {
    switch (status) {
      case 'planned':
        return t('statusPlanned');
      case 'progress':
        return t('statusProgress');
      case 'completed':
        return t('statusCompleted');
      case 'wont_do':
        return t('statusWontDo');
      default:
        return t('statusOpen');
    }
  };

  // Determine loading/error states
  const isPaused = appFetchStatus === 'paused' || itemFetchStatus === 'paused';
  const hasError = appError || itemError;
  const itemPending = itemStatus === 'pending' && !itemError && !!id;
  const isLoadingWithNoData = !item && ((appLoading || itemLoading) && !app || itemPending);

  // Handle offline/paused state
  if (isPaused) {
    return (
      <div className="min-h-screen bg-background">
        <Header />
        <main className="container py-8">
          <div className="max-w-3xl mx-auto">
            <OfflineState 
              onRetry={() => {
                refetchApp();
                refetchItem();
              }} 
            />
          </div>
        </main>
      </div>
    );
  }

  // Handle error state
  if (hasError && !app && !item) {
    return (
      <div className="min-h-screen bg-background">
        <Header />
        <main className="container py-8">
          <div className="max-w-3xl mx-auto">
            <QueryErrorState 
              error={appError || itemError} 
              onRetry={() => {
                refetchApp();
                refetchItem();
              }} 
            />
          </div>
        </main>
      </div>
    );
  }

  // Show skeleton only when loading with no data
  if (isLoadingWithNoData) {
    return (
      <div className="min-h-screen bg-background">
        <Header />
        <main className="container py-8">
          <div className="max-w-3xl mx-auto">
            <Skeleton className="h-8 w-32 mb-6" />
            <Skeleton className="h-64 w-full mb-8" />
            <Skeleton className="h-32 w-full" />
          </div>
        </main>
      </div>
    );
  }

  if (!app || !item) {
    return (
      <div className="min-h-screen bg-background">
        <Header />
        <main className="container py-12">
          <div className="text-center">
            <p className="text-muted-foreground">Feedback not found</p>
            <Button asChild className="mt-4">
              <Link to={slug ? `/app/${slug}` : '/'}>{t('back')}</Link>
            </Button>
          </div>
        </main>
      </div>
    );
  }

  // Determine comments state
  const isCommentsPaused = commentsFetchStatus === 'paused';
  const commentsHasError = commentsError && !comments;
  const commentsShowSkeleton = commentsLoading && !comments;

  return (
    <div className="min-h-screen bg-background">
      <Header />
      
      <main className="container py-8">
        <div className="max-w-3xl mx-auto">
          {/* Back link */}
          <div className="flex items-center justify-between mb-6">
            <Link
              to={`/app/${slug}`}
              className="inline-flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors"
            >
              <ArrowLeft className="h-4 w-4" />
              {t('back')} to {app.name}
            </Link>
            
            {isAdmin && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setDeleteDialogOpen(true)}
                className="text-destructive hover:text-destructive hover:bg-destructive/10"
              >
                <Trash2 className="h-4 w-4 mr-2" />
                {t('deleteFeedback')}
              </Button>
            )}
          </div>

          {/* Main content */}
          <div className="animate-fade-in">
            <Card>
              <CardContent className="p-6">
                <div className="flex-1 min-w-0">
                  {/* Header row with badges */}
                  <div className="flex items-center gap-2 flex-wrap mb-3">
                    <Badge variant={item.type === 'feature' ? 'feature' : 'bug'}>
                      {item.type === 'feature' ? t('feature') : t('bug')}
                    </Badge>
                    {item.type === 'bug' && item.platform && (
                      <Badge variant="secondary">
                        {normalizePlatformLabel(item.platform)}
                      </Badge>
                    )}
                    
                    {isAdmin ? (
                      <StatusSelect
                        value={item.status}
                        onValueChange={handleStatusChange}
                      />
                    ) : (
                      <Badge variant={item.status as 'open' | 'planned' | 'progress' | 'completed' | 'wont_do'}>
                        {getStatusLabel(item.status)}
                      </Badge>
                    )}
                  </div>
                    
                  {app && <ItemKeyLabel appKey={app.item_key} number={item.number} className="block mb-1" />}
                  <h1 className="text-2xl font-bold mb-4">{item.title}</h1>
                    
                  <RichText text={item.description} className="text-muted-foreground" />

                  {/* Attached screenshots */}
                  {attachments && attachments.length > 0 && (
                    <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-3">
                      {attachments.map((att) => (
                        <div key={att.id} className="relative group">
                          <a href={att.image_url} target="_blank" rel="noopener noreferrer">
                            <img
                              src={att.image_url}
                              alt="Screenshot"
                              className="w-full h-32 object-cover rounded-lg border border-border hover:opacity-90 transition-opacity"
                              loading="lazy"
                            />
                          </a>
                          {isAdmin && (
                            <button
                              onClick={() => {
                                deleteAttachment.mutate(
                                  { attachmentId: att.id, imageUrl: att.image_url },
                                  {
                                    onSuccess: () => toast({ title: t('screenshotDeleted') }),
                                    onError: (err) => toast({ title: 'Error', description: (err as Error).message, variant: 'destructive' }),
                                  }
                                );
                              }}
                              className="absolute top-1 right-1 bg-destructive text-destructive-foreground rounded-full p-1 opacity-0 group-hover:opacity-100 transition-opacity"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                    
                  {/* Admin-only: show submitter email if available */}
                  {isAdmin && item.submitter_email && (
                    <div className="mt-4 flex items-center gap-2 text-sm">
                      <span className="text-muted-foreground">{t('submitterEmail')}:</span>
                      <a 
                        href={`mailto:${item.submitter_email}`}
                        className="text-primary hover:underline"
                      >
                        {item.submitter_email}
                      </a>
                    </div>
                  )}
                    
                  {/* Release assignments */}
                  <div className="mt-4 space-y-2">
                    {isAdmin && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Tag className="h-4 w-4 text-muted-foreground" />
                        <Input
                          value={releaseVersionInput}
                          onChange={(e) => setReleaseVersionInput(e.target.value)}
                          placeholder={t('versionPlaceholder')}
                          className="w-36 h-8"
                        />
                        <Select value={releasePlatformInput} onValueChange={setReleasePlatformInput}>
                          <SelectTrigger className="w-36 h-8">
                            <SelectValue placeholder={t('platform')} />
                          </SelectTrigger>
                          <SelectContent>
                            {releasePlatformOptions.map((platform) => (
                              <SelectItem key={platform} value={platform}>
                                {normalizePlatformLabel(platform)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <Button
                          size="sm"
                          onClick={async () => {
                            if (!app || !item || !releaseVersionInput.trim() || !releasePlatformInput) return;
                            await assignFeedbackRelease.mutateAsync({
                              appId: app.id,
                              feedbackId: item.id,
                              semver: releaseVersionInput.trim(),
                              platform: releasePlatformInput,
                            });
                            toast({ title: t('appUpdated') });
                          }}
                          disabled={assignFeedbackRelease.isPending || !releaseVersionInput.trim() || !releasePlatformInput}
                        >
                          {t('setVersion')}
                        </Button>
                      </div>
                    )}

                    {releaseTargets.length > 0 && (
                      <div className="flex items-center gap-2 flex-wrap text-sm">
                        <Tag className="h-4 w-4 text-muted-foreground" />
                        <ReleaseTargetBadges
                          targets={releaseTargets}
                          isAdmin={isAdmin}
                          isRemoving={removeFeedbackReleaseTarget.isPending}
                          label={t('includedInVersion')}
                          onRemove={async (targetId) => {
                            try {
                              await removeFeedbackReleaseTarget.mutateAsync({
                                targetId,
                                feedbackId: item.id,
                                appId: app.id,
                              });
                              toast({ title: 'Version removed' });
                            } catch (error) {
                              toast({
                                title: 'Error',
                                description: (error as Error).message,
                                variant: 'destructive',
                              });
                            }
                          }}
                        />
                      </div>
                    )}
                  </div>
                    
                  {/* Footer: heart + timestamp */}
                  <div className="flex items-center justify-between mt-6 pt-4 border-t border-border">
                    <VoteButton
                      count={item.vote_count}
                      voted={votedItems?.has(item.id) || false}
                      onVote={handleVote}
                      disabled={item.status === 'completed' || item.status === 'wont_do'}
                    />
                    <p className="text-sm text-muted-foreground">
                      {formatDistanceToNow(new Date(item.created_at), {
                        addSuffix: true,
                        locale: dateLocale,
                      })}
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>

          {/* Comments section */}
          <div className="mt-8 animate-fade-in" style={{ animationDelay: '100ms' }}>
            <h2 className="text-xl font-semibold mb-4">
              {t('comments')} ({comments?.length || 0})
            </h2>
            
            <div className="space-y-4">
              {isCommentsPaused ? (
                <OfflineState onRetry={refetchComments} />
              ) : commentsHasError ? (
                <QueryErrorState error={commentsError} onRetry={refetchComments} />
              ) : commentsShowSkeleton ? (
                [1, 2].map((i) => (
                  <Skeleton key={i} className="h-24 w-full" />
                ))
              ) : (
                comments?.map((comment) => (
                  <Card key={comment.id}>
                    <CardContent className="p-4">
                      <div className="flex items-start gap-3">
                        <div
                          className={`w-8 h-8 rounded-full flex items-center justify-center ${
                            comment.is_admin
                              ? 'bg-primary text-primary-foreground'
                              : 'bg-muted'
                          }`}
                        >
                          {comment.is_admin ? (
                            <ShieldCheck className="h-4 w-4" />
                          ) : (
                            <User className="h-4 w-4" />
                          )}
                        </div>
                        
                        <div className="flex-1">
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-medium">
                              {comment.is_admin ? 'Admin' : 'User'}
                            </span>
                            <span className="text-sm text-muted-foreground">
                              {formatDistanceToNow(new Date(comment.created_at), {
                                addSuffix: true,
                                locale: dateLocale,
                              })}
                            </span>
                          </div>
                          <RichText text={comment.content} className="text-muted-foreground" />
                        </div>
                        
                        {/* Admin can delete user comments */}
                        {isAdmin && !comment.is_admin && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground hover:text-destructive"
                            onClick={() => setDeleteCommentId(comment.id)}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ))
              )}
              
              {!commentsLoading && !isCommentsPaused && !commentsHasError && (!comments || comments.length === 0) && (
                <p className="text-center text-muted-foreground py-8">
                  {t('noComments')}
                </p>
              )}
            </div>

            {/* Add comment - admin gets simple form */}
            {isAdmin ? (
              <>
                <Separator className="my-6" />
                
                <div className="space-y-3">
                  <h3 className="font-medium">{t('addComment')}</h3>
                  <Textarea
                    placeholder={t('commentPlaceholder')}
                    value={newComment}
                    onChange={(e) => setNewComment(e.target.value)}
                    rows={3}
                  />
                  <Button
                    onClick={handleAddComment}
                    disabled={!newComment.trim() || createComment.isPending}
                  >
                    <Send className="h-4 w-4 mr-2" />
                    {t('submit')}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <Separator className="my-6" />
                
                <div className="space-y-4">
                  <h3 className="font-medium">{t('addComment')}</h3>
                  
                  <div className="space-y-2">
                    <Label htmlFor="user-email">{t('yourEmail')}</Label>
                    <Input
                      id="user-email"
                      type="email"
                      placeholder={t('emailPlaceholder')}
                      value={userEmail}
                      onChange={(e) => setUserEmail(e.target.value)}
                    />
                  </div>
                  
                  <div className="space-y-2">
                    <Textarea
                      placeholder={t('commentPlaceholder')}
                      value={newComment}
                      onChange={(e) => setNewComment(e.target.value)}
                      rows={3}
                    />
                  </div>
                  
                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id="notify-on-reply"
                      checked={notifyOnReply}
                      onCheckedChange={(checked) => setNotifyOnReply(checked === true)}
                    />
                    <Label 
                      htmlFor="notify-on-reply" 
                      className="text-sm text-muted-foreground cursor-pointer"
                    >
                      {t('notifyOnReply')}
                    </Label>
                  </div>
                  
                  <Button
                    onClick={handleAddUserComment}
                    disabled={!newComment.trim() || !userEmail.trim() || isSubmittingUserComment}
                  >
                    <Send className="h-4 w-4 mr-2" />
                    {t('postComment')}
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      </main>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('deleteFeedback')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('confirmDeleteFeedback')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteFeedback}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleteFeedback.isPending}
            >
              {t('delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Comment Confirmation Dialog */}
      <AlertDialog open={!!deleteCommentId} onOpenChange={(open) => !open && setDeleteCommentId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('deleteComment')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('confirmDeleteComment')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                if (deleteCommentId && item) {
                  try {
                    await deleteComment.mutateAsync({ commentId: deleteCommentId, feedbackId: item.id });
                    setDeleteCommentId(null);
                    toast({ title: t('commentDeleted') });
                  } catch (error) {
                    toast({
                      title: 'Error',
                      description: (error as Error).message,
                      variant: 'destructive',
                    });
                  }
                }
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleteComment.isPending}
            >
              {t('delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
